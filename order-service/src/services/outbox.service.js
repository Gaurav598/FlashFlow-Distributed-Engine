import crypto from "node:crypto";
import mongoose from "mongoose";
import redis from "../db/redis.js";
import { Order } from "../models/order.model.js";
import { OutboxEvent } from "../models/outbox.model.js";
import { OrderStatusEnum, PaymentStatusEnum } from "../utils/constants.js";
import { ordersTotal, outboxEventsTotal, paymentOutcomesTotal } from "../utils/metrics.js";

export const ORDER_EVENTS_STREAM = process.env.ORDER_EVENTS_STREAM || "ff:events:orders";
export const PAYMENT_EVENTS_STREAM = process.env.PAYMENT_EVENTS_STREAM || "ff:events:payments";
export const FAST_ORDERS_STREAM = process.env.FAST_ORDERS_STREAM || "ff:events:fast-orders";
const PAYMENT_GROUP = "payment-processors";
const FAST_PERSIST_GROUP = "mongo-persisters";
const CONSUMER_NAME = `order-worker-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
const MAX_OUTBOX_ATTEMPTS = 10;
const ORDER_STREAM_MAXLEN = Number(process.env.ORDER_STREAM_MAXLEN || 200_000);
const PAYMENT_STREAM_MAXLEN = Number(process.env.PAYMENT_STREAM_MAXLEN || 200_000);
const PAYMENT_RECOVERY_GRACE_MS = Number(process.env.PAYMENT_RECOVERY_GRACE_MS || 10_000);

let groupInitialized = false;
let fastGroupInitialized = false;

function parseFields(flat) {
  const obj = {};
  for (let i = 0; i < flat.length; i += 2) {
    obj[flat[i]] = flat[i + 1];
  }
  return obj;
}

export async function enqueueOutboxEvent({ eventId, aggregateId, type, payload, traceId = null }) {
  try {
    await OutboxEvent.updateOne(
      { eventId },
      {
        $setOnInsert: {
          eventId,
          aggregateId: String(aggregateId),
          type,
          payload,
          traceId,
          status: "pending",
          nextAttemptAt: new Date(),
        },
      },
      { upsert: true },
    );
    outboxEventsTotal.inc({ type, status: "enqueued" });
  } catch (error) {
    if (error?.code !== 11000) {
      console.error("Failed to enqueue outbox event:", error.message);
    }
  }
}

export async function relayPendingOutboxBatch(limit = 100) {
  if (!redis || redis.status !== "ready") return 0;
  const now = new Date();
  const pending = await OutboxEvent.find({
    status: "pending",
    nextAttemptAt: { $lte: now },
  }).sort({ nextAttemptAt: 1 }).limit(limit);

  let published = 0;
  for (const event of pending) {
    try {
      const streamId = await redis.xadd(
        ORDER_EVENTS_STREAM,
        "MAXLEN", "~", String(ORDER_STREAM_MAXLEN),
        "*",
        "eventId", event.eventId,
        "type", event.type,
        "aggregateId", event.aggregateId,
        "traceId", event.traceId || "",
        "emittedAt", new Date().toISOString(),
        "payload", JSON.stringify(event.payload),
      );
      await OutboxEvent.updateOne(
        { _id: event._id, status: "pending" },
        {
          $set: {
            status: "published",
            publishedAt: new Date(),
            streamId,
            lastError: null,
          },
          $inc: { attempts: 1 },
        },
      );
      outboxEventsTotal.inc({ type: event.type, status: "published" });
      published += 1;
    } catch (error) {
      const nextAttempts = event.attempts + 1;
      const dead = nextAttempts >= MAX_OUTBOX_ATTEMPTS;
      await OutboxEvent.updateOne(
        { _id: event._id, status: "pending" },
        {
          $set: {
            status: dead ? "dead_letter" : "pending",
            lastError: error.message,
            nextAttemptAt: new Date(Date.now() + Math.min(30_000, 250 * (2 ** Math.min(nextAttempts, 7)))),
          },
          $inc: { attempts: 1 },
        },
      );
      outboxEventsTotal.inc({ type: event.type, status: dead ? "dead_letter" : "retry" });
    }
  }
  return published;
}

export async function ensurePaymentConsumerGroup() {
  if (!redis || redis.status !== "ready" || groupInitialized) return groupInitialized;
  try {
    await redis.xgroup("CREATE", ORDER_EVENTS_STREAM, PAYMENT_GROUP, "0", "MKSTREAM");
    groupInitialized = true;
  } catch (error) {
    if (String(error?.message || "").includes("BUSYGROUP")) {
      groupInitialized = true;
    } else {
      throw error;
    }
  }
  return groupInitialized;
}

async function emitPaymentEvent(order, nextStatus, paymentRef, traceId = "") {
  if (!redis || redis.status !== "ready") return;
  try {
    await redis.xadd(
      PAYMENT_EVENTS_STREAM,
      "MAXLEN", "~", String(PAYMENT_STREAM_MAXLEN),
      "*",
      "eventId", `${order._id}:payment.${nextStatus}`,
      "type", `payment.${nextStatus}`,
      "aggregateId", String(order._id),
      "traceId", traceId || order.traceId || "",
      "emittedAt", new Date().toISOString(),
      "payload", JSON.stringify({
        orderId: String(order._id),
        productId: order.productId,
        quantity: order.quantity,
        paymentStatus: nextStatus,
        paymentReference: paymentRef,
      }),
    );
  } catch (error) {
    console.error("Failed to emit payment event:", error.message);
  }
}

async function capturePaymentForOrder(orderId, { simulatePaymentFailure = false, traceId = "" } = {}) {
  const shouldFail = Boolean(simulatePaymentFailure);
  const nextStatus = shouldFail ? PaymentStatusEnum.FAILED : PaymentStatusEnum.CAPTURED;
  const paymentRef = shouldFail ? null : `pay_${crypto.randomBytes(6).toString("hex")}`;

  const updated = await Order.findOneAndUpdate(
    {
      _id: orderId,
      status: OrderStatusEnum.CONFIRMED,
      paymentStatus: PaymentStatusEnum.PENDING,
    },
    {
      $set: {
        paymentStatus: nextStatus,
        paymentReference: paymentRef,
        ...(shouldFail ? {} : { paidAt: new Date() }),
      },
    },
    { returnDocument: "after" },
  );

  if (updated) {
    paymentOutcomesTotal.inc({ status: nextStatus });
    await emitPaymentEvent(updated, nextStatus, paymentRef, traceId);
  }
  return updated;
}

async function handleStreamEntry(entryId, fields) {
  const data = parseFields(fields);
  if (data.type !== "order.confirmed") {
    await redis.xack(ORDER_EVENTS_STREAM, PAYMENT_GROUP, entryId);
    return;
  }

  let payload = {};
  try {
    payload = JSON.parse(data.payload || "{}");
  } catch {
    payload = {};
  }

  await capturePaymentForOrder(data.aggregateId, {
    simulatePaymentFailure: payload.simulatePaymentFailure,
    traceId: data.traceId || "",
  });

  await redis.xack(ORDER_EVENTS_STREAM, PAYMENT_GROUP, entryId);
}

async function runConcurrent(items, concurrency, worker) {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(worker));
  }
}

export async function processPaymentStreamBatch(limit = 100) {
  if (!redis || redis.status !== "ready") return 0;
  await ensurePaymentConsumerGroup();

  let processed = 0;
  let response;
  try {
    response = await redis.xreadgroup(
      "GROUP", PAYMENT_GROUP, CONSUMER_NAME,
      "COUNT", String(limit),
      "STREAMS", ORDER_EVENTS_STREAM, ">",
    );
  } catch (error) {
    if (String(error?.message || "").includes("NOGROUP")) {
      groupInitialized = false;
      await ensurePaymentConsumerGroup();
      return 0;
    }
    throw error;
  }

  if (Array.isArray(response)) {
    for (const [, entries] of response) {
      await runConcurrent(entries, 10, ([entryId, fields]) => handleStreamEntry(entryId, fields));
      processed += entries.length;
    }
  }

  // Reclaim stale pending entries left behind by crashed workers (>30s idle).
  const reclaimed = await redis.xautoclaim(
    ORDER_EVENTS_STREAM,
    PAYMENT_GROUP,
    CONSUMER_NAME,
    "30000",
    "0-0",
    "COUNT", "25",
  ).catch(() => null);

  if (Array.isArray(reclaimed) && Array.isArray(reclaimed[1])) {
    const valid = reclaimed[1].filter((entry) => Array.isArray(entry?.[1]));
    await runConcurrent(valid, 10, ([entryId, fields]) => handleStreamEntry(entryId, fields));
    processed += valid.length;
  }

  return processed;
}

export async function ensureFastOrderConsumerGroup() {
  if (!redis || redis.status !== "ready" || fastGroupInitialized) return fastGroupInitialized;
  try {
    await redis.xgroup("CREATE", FAST_ORDERS_STREAM, FAST_PERSIST_GROUP, "0", "MKSTREAM");
    fastGroupInitialized = true;
  } catch (error) {
    if (String(error?.message || "").includes("BUSYGROUP")) {
      fastGroupInitialized = true;
    } else {
      throw error;
    }
  }
  return fastGroupInitialized;
}

async function persistFastOrderEntries(entries) {
  if (!entries || entries.length === 0) return 0;

  const ops = [];
  const parsedRows = [];
  const entryIds = [];

  for (const [entryId, fields] of entries) {
    entryIds.push(entryId);
    if (!Array.isArray(fields)) continue;
    const data = parseFields(fields);
    if (!data.orderId || !mongoose.Types.ObjectId.isValid(data.orderId)) continue;

    const objectId = new mongoose.Types.ObjectId(data.orderId);
    const createdAtMs = Number(data.createdAt) || Date.now();
    const createdDate = new Date(createdAtMs);
    const quantity = Math.max(1, Number(data.quantity) || 1);
    const paymentRef = `pay_fast_${data.orderId.slice(-12)}`;

    ops.push({
      updateOne: {
        filter: { _id: objectId },
        update: {
          $setOnInsert: {
            _id: objectId,
            userId: data.userId || "unknown",
            productId: data.productId || "unknown",
            quantity,
            idempotencyKey: data.idempotencyKey || data.orderId,
            reservationId: data.orderId,
            status: OrderStatusEnum.CONFIRMED,
            paymentStatus: PaymentStatusEnum.CAPTURED,
            paymentReference: paymentRef,
            paidAt: createdDate,
            confirmedAt: createdDate,
            traceId: data.traceId || null,
            simulatePaymentFailure: false,
            cancellationRequested: false,
            attempts: 1,
            nextAttemptAt: new Date(0),
            lockedUntil: new Date(0),
          },
        },
        upsert: true,
      },
    });
    parsedRows.push({
      orderId: data.orderId,
      productId: data.productId || "unknown",
      quantity,
      paymentRef,
      traceId: data.traceId || "",
      emittedAt: createdDate.toISOString(),
    });
  }

  let upsertedCount = 0;
  if (ops.length > 0) {
    try {
      const result = await Order.bulkWrite(ops, { ordered: false });
      upsertedCount = result.upsertedCount || 0;
    } catch (error) {
      const writeErrors = error?.writeErrors || [];
      const nonDuplicateErrors = writeErrors.filter((e) => e.code !== 11000);
      if (nonDuplicateErrors.length > 0 || (writeErrors.length === 0 && error?.code !== 11000)) {
        throw error;
      }
      upsertedCount = error?.result?.upsertedCount || 0;
    }
  }

  if (upsertedCount > 0) {
    ordersTotal.inc({ status: OrderStatusEnum.CONFIRMED }, upsertedCount);
    paymentOutcomesTotal.inc({ status: PaymentStatusEnum.CAPTURED }, upsertedCount);
  }

  // Emit a bounded tail sample into ff:events:payments so Dashboard feed stays real-time without bottlenecking 5k RPS bursts
  const sampleRows = parsedRows.slice(-20);
  if (sampleRows.length > 0 && redis && redis.status === "ready") {
    const pipe = redis.pipeline();
    for (const row of sampleRows) {
      pipe.xadd(
        PAYMENT_EVENTS_STREAM,
        "MAXLEN", "~", String(PAYMENT_STREAM_MAXLEN),
        "*",
        "eventId", `${row.orderId}:payment.captured`,
        "type", "payment.captured",
        "aggregateId", row.orderId,
        "traceId", row.traceId,
        "emittedAt", row.emittedAt,
        "payload", JSON.stringify({
          orderId: row.orderId,
          productId: row.productId,
          quantity: row.quantity,
          paymentStatus: PaymentStatusEnum.CAPTURED,
          paymentReference: row.paymentRef,
          mode: "fast",
        }),
      );
    }
    await pipe.exec().catch(() => {});
  }

  if (entryIds.length > 0) {
    await redis.xack(FAST_ORDERS_STREAM, FAST_PERSIST_GROUP, ...entryIds);
  }

  return entryIds.length;
}

export async function processFastOrderStreamBatch(limit = 500) {
  if (!redis || redis.status !== "ready") return 0;
  await ensureFastOrderConsumerGroup();

  let processed = 0;
  let response;
  try {
    response = await redis.xreadgroup(
      "GROUP", FAST_PERSIST_GROUP, CONSUMER_NAME,
      "COUNT", String(limit),
      "STREAMS", FAST_ORDERS_STREAM, ">",
    );
  } catch (error) {
    if (String(error?.message || "").includes("NOGROUP")) {
      fastGroupInitialized = false;
      await ensureFastOrderConsumerGroup();
      return 0;
    }
    throw error;
  }

  if (Array.isArray(response)) {
    for (const [, entries] of response) {
      processed += await persistFastOrderEntries(entries);
    }
  }

  const reclaimed = await redis.xautoclaim(
    FAST_ORDERS_STREAM,
    FAST_PERSIST_GROUP,
    CONSUMER_NAME,
    "30000",
    "0-0",
    "COUNT", "100",
  ).catch(() => null);

  if (Array.isArray(reclaimed) && Array.isArray(reclaimed[1]) && reclaimed[1].length > 0) {
    const valid = reclaimed[1].filter((entry) => Array.isArray(entry?.[1]));
    processed += await persistFastOrderEntries(valid);
  }

  return processed;
}

// Safety net: recovers any confirmed order stuck in paymentStatus="pending"
// (for example if Redis Stream evicted older unread entries during a massive spike).
export async function recoverStrandedPendingPayments(limit = 200) {
  const cutoff = new Date(Date.now() - PAYMENT_RECOVERY_GRACE_MS);
  const stranded = await Order.find({
    status: OrderStatusEnum.CONFIRMED,
    paymentStatus: PaymentStatusEnum.PENDING,
    confirmedAt: { $lte: cutoff },
  }).select("_id simulatePaymentFailure traceId").limit(limit).lean();

  if (stranded.length === 0) return 0;

  await runConcurrent(stranded, 20, (order) =>
    capturePaymentForOrder(order._id, {
      simulatePaymentFailure: order.simulatePaymentFailure,
      traceId: order.traceId || "",
    }),
  );

  return stranded.length;
}

async function readRecentFromStream(streamKey, limit) {
  const raw = await redis.xrevrange(streamKey, "+", "-", "COUNT", String(limit)).catch(() => []);
  return raw.map(([id, fields]) => {
    const parsed = parseFields(fields);
    let payload = {};
    try { payload = JSON.parse(parsed.payload || "{}"); } catch {}
    return {
      streamKey,
      streamId: id,
      eventId: parsed.eventId,
      type: parsed.type,
      aggregateId: parsed.aggregateId,
      traceId: parsed.traceId || null,
      emittedAt: parsed.emittedAt || null,
      payload,
    };
  });
}

export async function getStreamSnapshot(limit = 25) {
  const [outboxAgg, paymentAgg, orderAgg, legacyConfirmedCount] = await Promise.all([
    OutboxEvent.aggregate([
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    Order.aggregate([
      { $match: { status: OrderStatusEnum.CONFIRMED, paymentStatus: { $exists: true } } },
      { $group: { _id: "$paymentStatus", count: { $sum: 1 } } },
    ]),
    Order.aggregate([
      { $match: { paymentStatus: { $exists: true } } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    Order.countDocuments({
      status: OrderStatusEnum.CONFIRMED,
      paymentStatus: { $exists: false },
    }),
  ]);

  const outboxCounts = { pending: 0, published: 0, dead_letter: 0 };
  for (const row of outboxAgg) outboxCounts[row._id] = row.count;

  const paymentCounts = { pending: 0, captured: 0, failed: 0 };
  for (const row of paymentAgg) {
    if (row._id in paymentCounts) paymentCounts[row._id] = row.count;
  }

  const orderCounts = {
    pending: 0,
    reserved: 0,
    cancel_pending: 0,
    confirmed: 0,
    rejected: 0,
    cancelled: 0,
    legacyConfirmed: legacyConfirmedCount,
  };
  for (const row of orderAgg) {
    if (row._id in orderCounts) orderCounts[row._id] = row.count;
  }

  let streamLength = 0;
  let paymentStreamLength = 0;
  let fastStreamLength = 0;
  let recentEvents = [];
  if (redis && redis.status === "ready") {
    const [oLen, pLen, fLen, oEvents, pEvents] = await Promise.all([
      redis.xlen(ORDER_EVENTS_STREAM).catch(() => 0),
      redis.xlen(PAYMENT_EVENTS_STREAM).catch(() => 0),
      redis.xlen(FAST_ORDERS_STREAM).catch(() => 0),
      readRecentFromStream(ORDER_EVENTS_STREAM, limit),
      readRecentFromStream(PAYMENT_EVENTS_STREAM, limit),
    ]);
    streamLength = oLen;
    paymentStreamLength = pLen;
    fastStreamLength = fLen;
    recentEvents = [...oEvents, ...pEvents]
      .sort((a, b) => (b.emittedAt || "").localeCompare(a.emittedAt || ""))
      .slice(0, limit);
  }

  return {
    streamKey: ORDER_EVENTS_STREAM,
    paymentStreamKey: PAYMENT_EVENTS_STREAM,
    fastStreamKey: FAST_ORDERS_STREAM,
    streamLength,
    paymentStreamLength,
    fastStreamLength,
    orderCounts,
    outboxCounts,
    paymentCounts,
    recentEvents,
  };
}

export async function resetClusterData() {
  const [prevOrders, prevOutbox] = await Promise.all([
    Order.estimatedDocumentCount().catch(() => 0),
    OutboxEvent.estimatedDocumentCount().catch(() => 0),
  ]);

  await Promise.all([
    Order.collection.drop().catch(() => {}),
    OutboxEvent.collection.drop().catch(() => {}),
  ]);
  await Promise.all([
    Order.createIndexes(),
    OutboxEvent.createIndexes(),
  ]);

  let redisKeysDeleted = 0;
  if (redis && redis.status === "ready") {
    const savedMode = await redis.get("ff:config:engine_mode").catch(() => null);
    redisKeysDeleted = await redis.dbsize().catch(() => 0);
    await redis.flushdb("ASYNC");
    if (savedMode === "fast" || savedMode === "sync") {
      await redis.set("ff:config:engine_mode", savedMode).catch(() => {});
    }
    groupInitialized = false;
    fastGroupInitialized = false;
  }

  return {
    ordersDeleted: prevOrders,
    outboxDeleted: prevOutbox,
    redisKeysDeleted,
    resetAt: new Date().toISOString(),
  };
}
