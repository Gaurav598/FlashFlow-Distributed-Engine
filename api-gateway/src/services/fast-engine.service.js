import crypto from "node:crypto";
import redis from "../db/redis.js";
import { fastOrdersTotal } from "../utils/metrics.js";

const KEY_PREFIX = "ff";
export const FAST_ORDERS_STREAM = process.env.FAST_ORDERS_STREAM || `${KEY_PREFIX}:events:fast-orders`;
const ENGINE_MODE_KEY = `${KEY_PREFIX}:config:engine_mode`;
const STREAM_MAXLEN = Number(process.env.FAST_STREAM_MAXLEN || 500_000);
const IDEMPOTENCY_TTL = 604_800;
const RETENTION_TTL = 604_800;

let cachedMode = process.env.ORDER_ENGINE_MODE === "fast" ? "fast" : "sync";
let cachedModeAt = 0;

// Single-RTT atomic Lua script:
// 1. Validates quantity, sale window (startsAt/endsAt), per-user cap (maxPerUser), optional waiting room pass
// 2. Enforces user-scoped idempotency (returns DUPLICATE or IDEMPOTENCY_CONFLICT)
// 3. Atomically decrements available -> sold (zero overselling!)
// 4. Persists reservation hash + idempotency key + XADD into ff:events:fast-orders for bulkWrite Mongo persistence
const FAST_ORDER_LUA = `
local inventory = KEYS[1]
local reservation = KEYS[2]
local idempotency = KEYS[3]
local sale = KEYS[4]
local user_counts = KEYS[5]
local queue_pass = KEYS[6]
local stream = KEYS[7]

local product_id = ARGV[1]
local quantity = tonumber(ARGV[2])
local order_id = ARGV[3]
local idempotency_key = ARGV[4]
local user_id = ARGV[5]
local now = tonumber(ARGV[6])
local trace_id = ARGV[7]
local idempotency_ttl = tonumber(ARGV[8])
local retention_ttl = tonumber(ARGV[9])
local stream_maxlen = ARGV[10]

if not quantity or quantity <= 0 or quantity ~= math.floor(quantity) then
  return cjson.encode({code='INVALID_QUANTITY'})
end
if redis.call('EXISTS', inventory) == 0 then
  return cjson.encode({code='PRODUCT_NOT_FOUND'})
end

-- Check idempotency BEFORE sale/stock checks so retries always return consistent result
local existing_id = redis.call('GET', idempotency)
if existing_id then
  local existing_key = '${KEY_PREFIX}:reservation:' .. existing_id
  if redis.call('EXISTS', existing_key) == 0 then
    return cjson.encode({code='IDEMPOTENCY_ORPHANED'})
  end
  local existing_product = redis.call('HGET', existing_key, 'productId')
  local existing_quantity = tonumber(redis.call('HGET', existing_key, 'quantity'))
  local existing_user = redis.call('HGET', existing_key, 'userId')
  if existing_product ~= product_id or existing_quantity ~= quantity or existing_user ~= user_id then
    return cjson.encode({code='IDEMPOTENCY_CONFLICT', orderId=existing_id})
  end
  return cjson.encode({
    code='DUPLICATE',
    orderId=existing_id,
    state=redis.call('HGET', existing_key, 'state') or 'COMMITTED',
    remainingStock=tonumber(redis.call('HGET', inventory, 'available') or '0')
  })
end

-- Enforce optional Flash Sale Scheduler & Rules
if redis.call('EXISTS', sale) == 1 then
  local starts_at = tonumber(redis.call('HGET', sale, 'startsAt') or '0')
  local ends_at = tonumber(redis.call('HGET', sale, 'endsAt') or '0')
  local max_per_user = tonumber(redis.call('HGET', sale, 'maxPerUser') or '0')
  local queue_required = redis.call('HGET', sale, 'queueRequired')

  if starts_at > 0 and now < starts_at then
    return cjson.encode({code='SALE_NOT_STARTED', startsAt=starts_at, startsInMs=(starts_at - now)})
  end
  if ends_at > 0 and now > ends_at then
    return cjson.encode({code='SALE_ENDED', endsAt=ends_at})
  end
  if queue_required == 'true' and redis.call('EXISTS', queue_pass) == 0 then
    return cjson.encode({code='QUEUE_REQUIRED'})
  end
  if max_per_user > 0 then
    local bought = tonumber(redis.call('HGET', user_counts, user_id) or '0')
    if (bought + quantity) > max_per_user then
      return cjson.encode({code='USER_LIMIT_EXCEEDED', maxPerUser=max_per_user, alreadyPurchased=bought})
    end
  end
end

local available = tonumber(redis.call('HGET', inventory, 'available') or '0')
if available < quantity then
  return cjson.encode({code='OUT_OF_STOCK', remainingStock=available})
end

local remaining = redis.call('HINCRBY', inventory, 'available', -quantity)
redis.call('HINCRBY', inventory, 'sold', quantity)
redis.call('HSET', inventory, 'updatedAt', tostring(now))

if redis.call('EXISTS', sale) == 1 then
  local max_per_user = tonumber(redis.call('HGET', sale, 'maxPerUser') or '0')
  if max_per_user > 0 then
    redis.call('HINCRBY', user_counts, user_id, quantity)
  end
end

redis.call('HSET', reservation,
  'reservationId', order_id,
  'orderId', order_id,
  'productId', product_id,
  'quantity', quantity,
  'userId', user_id,
  'idempotencyKey', idempotency_key,
  'state', 'COMMITTED',
  'mode', 'fast',
  'createdAt', tostring(now),
  'updatedAt', tostring(now),
  'committedAt', tostring(now))
redis.call('EXPIRE', reservation, retention_ttl)
redis.call('SET', idempotency, order_id, 'EX', idempotency_ttl)

local stream_id = redis.call('XADD', stream, 'MAXLEN', '~', stream_maxlen, '*',
  'orderId', order_id,
  'userId', user_id,
  'productId', product_id,
  'quantity', tostring(quantity),
  'idempotencyKey', idempotency_key,
  'traceId', trace_id,
  'createdAt', tostring(now))

return cjson.encode({
  code='COMMITTED',
  orderId=order_id,
  state='COMMITTED',
  remainingStock=remaining,
  streamId=stream_id
})
`;

const JOIN_QUEUE_LUA = `
local queue = KEYS[1]
local pass_key = KEYS[2]
local user_id = ARGV[1]
local now = tonumber(ARGV[2])

if redis.call('EXISTS', pass_key) == 1 then
  return cjson.encode({status='admitted', position=0, queueSize=redis.call('ZCARD', queue), ttlMs=redis.call('PTTL', pass_key)})
end
redis.call('ZADD', queue, 'NX', now, user_id)
local rank = redis.call('ZRANK', queue, user_id)
local size = redis.call('ZCARD', queue)
return cjson.encode({status='waiting', position=(rank + 1), queueSize=size})
`;

const ADMIT_QUEUE_LUA = `
local queue = KEYS[1]
local count = tonumber(ARGV[1])
local pass_ttl = tonumber(ARGV[2])
local prefix = ARGV[3]
local now = ARGV[4]

local popped = redis.call('ZPOPMIN', queue, count)
local admitted = {}
for i = 1, #popped, 2 do
  local user_id = popped[i]
  redis.call('SET', prefix .. user_id, now, 'EX', pass_ttl)
  table.insert(admitted, user_id)
end
return cjson.encode({admittedCount=#admitted, remaining=redis.call('ZCARD', queue)})
`;

let fastOrderSha = null;
const OID_PROCESS_RANDOM = crypto.randomBytes(5).toString("hex");
let oidCounter = crypto.randomInt(0, 0xffffff);

function generateObjectIdHex() {
  const ts = Math.floor(Date.now() / 1000).toString(16).padStart(8, "0");
  oidCounter = (oidCounter + 1) & 0xffffff;
  return `${ts}${OID_PROCESS_RANDOM}${oidCounter.toString(16).padStart(6, "0")}`;
}

async function evalFastOrder(keys, args) {
  if (!fastOrderSha) {
    fastOrderSha = await redis.script("LOAD", FAST_ORDER_LUA);
  }
  try {
    return await redis.evalsha(fastOrderSha, keys.length, ...keys, ...args);
  } catch (error) {
    if (String(error?.message || "").includes("NOSCRIPT")) {
      fastOrderSha = await redis.script("LOAD", FAST_ORDER_LUA);
      return redis.evalsha(fastOrderSha, keys.length, ...keys, ...args);
    }
    throw error;
  }
}

export async function getEngineMode() {
  const now = Date.now();
  if (now - cachedModeAt < 500 || !redis || redis.status !== "ready") {
    return cachedMode;
  }
  try {
    const val = await redis.get(ENGINE_MODE_KEY);
    if (val === "fast" || val === "sync") cachedMode = val;
    cachedModeAt = now;
  } catch {}
  return cachedMode;
}

export async function setEngineMode(mode) {
  if (mode !== "sync" && mode !== "fast") throw new Error("mode must be 'sync' or 'fast'");
  cachedMode = mode;
  cachedModeAt = Date.now();
  if (redis && redis.status === "ready") {
    await redis.set(ENGINE_MODE_KEY, mode);
  }
  return mode;
}

export async function executeFastOrder({ userId, productId, quantity, idempotencyKey, traceId = "" }) {
  if (!redis || redis.status !== "ready") {
    return { code: "REDIS_UNAVAILABLE" };
  }
  const orderId = generateObjectIdHex();
  const now = Date.now();
  const keys = [
    `${KEY_PREFIX}:inventory:${productId}`,
    `${KEY_PREFIX}:reservation:${orderId}`,
    `${KEY_PREFIX}:idempotency:${userId}:${idempotencyKey}`,
    `${KEY_PREFIX}:sale:${productId}`,
    `${KEY_PREFIX}:sale:user:${productId}`,
    `${KEY_PREFIX}:queue:pass:${productId}:${userId}`,
    FAST_ORDERS_STREAM,
  ];
  const args = [
    productId,
    quantity,
    orderId,
    idempotencyKey,
    userId,
    now,
    traceId,
    IDEMPOTENCY_TTL,
    RETENTION_TTL,
    String(STREAM_MAXLEN),
  ];
  const raw = await evalFastOrder(keys, args);
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  fastOrdersTotal.inc({ code: parsed.code || "UNKNOWN" });
  return parsed;
}

export async function setSaleSchedule(productId, { startsAt = 0, endsAt = 0, maxPerUser = 0, queueRequired = false }) {
  if (!redis || redis.status !== "ready") throw new Error("Redis unavailable");
  const key = `${KEY_PREFIX}:sale:${productId}`;
  await redis.hset(key, {
    productId,
    startsAt: String(startsAt || 0),
    endsAt: String(endsAt || 0),
    maxPerUser: String(maxPerUser || 0),
    queueRequired: queueRequired ? "true" : "false",
    updatedAt: String(Date.now()),
  });
  return getSaleSchedule(productId);
}

export async function getSaleSchedule(productId) {
  if (!redis || redis.status !== "ready") return null;
  const data = await redis.hgetall(`${KEY_PREFIX}:sale:${productId}`);
  const now = Date.now();
  if (!data || Object.keys(data).length === 0) {
    return { productId, configured: false, phase: "live", startsAt: 0, endsAt: 0, maxPerUser: 0, queueRequired: false };
  }
  const startsAt = Number(data.startsAt || 0);
  const endsAt = Number(data.endsAt || 0);
  const maxPerUser = Number(data.maxPerUser || 0);
  const queueRequired = data.queueRequired === "true";
  let phase = "live";
  if (startsAt > 0 && now < startsAt) phase = "scheduled";
  else if (endsAt > 0 && now > endsAt) phase = "ended";
  return {
    productId,
    configured: true,
    phase,
    startsAt,
    endsAt,
    startsInMs: startsAt > now ? startsAt - now : 0,
    endsInMs: endsAt > now ? endsAt - now : 0,
    maxPerUser,
    queueRequired,
    updatedAt: Number(data.updatedAt || 0),
  };
}

export async function joinWaitingRoom(productId, userId) {
  if (!redis || redis.status !== "ready") throw new Error("Redis unavailable");
  const raw = await redis.eval(
    JOIN_QUEUE_LUA,
    2,
    `${KEY_PREFIX}:queue:${productId}`,
    `${KEY_PREFIX}:queue:pass:${productId}:${userId}`,
    userId,
    Date.now(),
  );
  const parsed = JSON.parse(raw);
  return {
    productId,
    ...parsed,
    estimatedWaitSec: parsed.status === "admitted" ? 0 : Math.ceil((parsed.position || 1) / 50),
  };
}

export async function getWaitingRoomStatus(productId, userId) {
  if (!redis || redis.status !== "ready") throw new Error("Redis unavailable");
  const passKey = `${KEY_PREFIX}:queue:pass:${productId}:${userId}`;
  const queueKey = `${KEY_PREFIX}:queue:${productId}`;
  const [ttlMs, rank, queueSize] = await Promise.all([
    redis.pttl(passKey),
    redis.zrank(queueKey, userId),
    redis.zcard(queueKey),
  ]);
  if (ttlMs > 0) {
    return { productId, status: "admitted", position: 0, queueSize, ttlMs, estimatedWaitSec: 0 };
  }
  if (rank !== null) {
    return {
      productId,
      status: "waiting",
      position: rank + 1,
      queueSize,
      estimatedWaitSec: Math.ceil((rank + 1) / 50),
    };
  }
  return { productId, status: "not_joined", position: null, queueSize };
}

export async function admitFromWaitingRoom(productId, count = 50, passTtlSeconds = 120) {
  if (!redis || redis.status !== "ready") throw new Error("Redis unavailable");
  const raw = await redis.eval(
    ADMIT_QUEUE_LUA,
    1,
    `${KEY_PREFIX}:queue:${productId}`,
    count,
    passTtlSeconds,
    `${KEY_PREFIX}:queue:pass:${productId}:`,
    String(Date.now()),
  );
  return { productId, ...JSON.parse(raw) };
}
