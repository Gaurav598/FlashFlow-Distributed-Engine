import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

function loadLocalEnv() {
  if (!fs.existsSync(".env")) return {};
  return Object.fromEntries(
    fs.readFileSync(".env", "utf8")
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => {
        const idx = line.indexOf("=");
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
  );
}

const fileEnv = loadLocalEnv();
const baseUrl = process.env.BASE_URL || "http://localhost:3000/api/v1";
const adminEmail = process.env.ADMIN_EMAIL || fileEnv.BOOTSTRAP_ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD || fileEnv.BOOTSTRAP_ADMIN_PASSWORD;
const redisPassword = process.env.REDIS_PASSWORD || fileEnv.REDIS_PASSWORD;

if (!adminEmail || !adminPassword || !redisPassword) {
  throw new Error("ADMIN_EMAIL, ADMIN_PASSWORD, and REDIS_PASSWORD are required");
}

function findContainer(service) {
  const out = execFileSync("docker", [
    "compose", "ps", "-q", service,
  ], { encoding: "utf8" }).trim();
  if (!out) throw new Error(`Container not found for service: ${service}`);
  return out;
}

async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/system/health`);
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Cluster did not return healthy within timeout");
}

async function api(path, { method = "GET", token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, payload };
}

async function waitForPayment(token, orderId, expectedStatus = "captured") {
  for (let i = 0; i < 40; i += 1) {
    const res = await api(`/orders/${orderId}`, { token });
    if (res.status === 200 && res.payload?.data?.paymentStatus === expectedStatus) {
      return res.payload.data;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Order ${orderId} did not reach paymentStatus=${expectedStatus}`);
}

const runId = Date.now();
const productId = `chaos-${runId}`;

// Login admin & create a dedicated chaos buyer
const adminLogin = await api("/auth/login", {
  method: "POST",
  body: { email: adminEmail, password: adminPassword },
});
assert.equal(adminLogin.status, 200);
const adminToken = adminLogin.payload.data.accessToken;

const buyer = {
  username: `chaos_buyer_${runId}`,
  email: `chaos_buyer_${runId}@flashflow.local`,
  password: "chaos-buyer-password-123",
};
const reg = await api("/auth/register", { method: "POST", body: buyer });
assert.equal(reg.status, 201);
const buyerLogin = await api("/auth/login", {
  method: "POST",
  body: { email: buyer.email, password: buyer.password },
});
assert.equal(buyerLogin.status, 200);
const buyerToken = buyerLogin.payload.data.accessToken;

// Drill 1: Trace propagation + Outbox -> Redis Streams -> Async Payment Capture
const customReqId = `chaos-req-${runId}`;
const init = await api(`/stock/products/${productId}`, {
  method: "PUT",
  token: adminToken,
  headers: { "X-Request-Id": customReqId },
  body: { quantity: 10 },
});
assert.equal(init.status, 200);
assert.equal(init.headers.get("x-request-id"), customReqId);
assert.ok(init.headers.get("x-trace-id"), "X-Trace-Id header must be returned");

const order1 = await api("/orders", {
  method: "POST",
  token: buyerToken,
  headers: { "Idempotency-Key": `chaos-ord1-${runId}`, "X-Request-Id": `chaos-ord1-req-${runId}` },
  body: { productId, quantity: 3 },
});
assert.equal(order1.status, 201);
assert.equal(order1.payload.data.status, "confirmed");
const capturedOrder1 = await waitForPayment(buyerToken, order1.payload.data.id, "captured");
assert.ok(capturedOrder1.paymentReference?.startsWith("pay_"));

const streamAfter1 = await api("/orders/events/stream", { token: adminToken });
assert.equal(streamAfter1.status, 200);
const eventTypes = new Set(
  streamAfter1.payload.data.recentEvents
    .filter((e) => e.aggregateId === order1.payload.data.id)
    .map((e) => e.type),
);
assert.ok(eventTypes.has("order.confirmed"), "order.confirmed missing from Redis Stream");
assert.ok(eventTypes.has("payment.captured"), "payment.captured missing from Redis Stream");

// Drill 2: Redis restart with AOF persistence
const redisContainer = findContainer("redis");
execFileSync("docker", ["exec", redisContainer, "redis-cli", "-a", redisPassword, "--no-auth-warning", "BGREWRITEAOF"]);
await new Promise((r) => setTimeout(r, 500));
const tRedisRestart = Date.now();
execFileSync("docker", ["restart", redisContainer]);
await waitForHealth(30_000);
const redisRecoveryMs = Date.now() - tRedisRestart;

const stockAfterRedisRestart = await api(`/stock/products/${productId}`, { token: adminToken });
assert.equal(stockAfterRedisRestart.status, 200);
assert.deepEqual(
  {
    initial: stockAfterRedisRestart.payload.data.initial,
    available: stockAfterRedisRestart.payload.data.available,
    reserved: stockAfterRedisRestart.payload.data.reserved,
    sold: stockAfterRedisRestart.payload.data.sold,
  },
  { initial: 10, available: 7, reserved: 0, sold: 3 },
);

// Drill 3: Order Service restart + post-restart order & async payment capture
const orderContainer = findContainer("order-service");
const tOrderRestart = Date.now();
execFileSync("docker", ["restart", orderContainer]);
await waitForHealth(30_000);
const orderRecoveryMs = Date.now() - tOrderRestart;

const order2 = await api("/orders", {
  method: "POST",
  token: buyerToken,
  headers: { "Idempotency-Key": `chaos-ord2-${runId}` },
  body: { productId, quantity: 2 },
});
assert.equal(order2.status, 201);
const capturedOrder2 = await waitForPayment(buyerToken, order2.payload.data.id, "captured");
assert.equal(capturedOrder2.paymentStatus, "captured");

// Drill 4: Simulated Redis key loss -> fail-closed -> admin reconciliation from MongoDB
execFileSync("docker", [
  "exec", redisContainer,
  "redis-cli", "-a", redisPassword, "--no-auth-warning",
  "DEL", `ff:inventory:${productId}`,
]);
const missingCheck = await api(`/stock/products/${productId}`, { token: adminToken });
assert.equal(missingCheck.status, 404);

const failClosed = await api("/orders", {
  method: "POST",
  token: buyerToken,
  headers: { "Idempotency-Key": `chaos-failclosed-${runId}` },
  body: { productId, quantity: 1 },
});
assert.equal(failClosed.status, 409);
assert.equal(failClosed.payload.data.terminalReason, "PRODUCT_NOT_FOUND");

const reconciled = await api(`/stock/products/${productId}/reconcile`, {
  method: "POST",
  token: adminToken,
  body: { totalQuantity: 10 },
});
assert.equal(reconciled.status, 200);
assert.deepEqual(
  {
    initial: reconciled.payload.data.initial,
    available: reconciled.payload.data.available,
    reserved: reconciled.payload.data.reserved,
    sold: reconciled.payload.data.sold,
  },
  { initial: 10, available: 5, reserved: 0, sold: 5 },
);

// Confirm normal purchases resume after reconciliation
const order3 = await api("/orders", {
  method: "POST",
  token: buyerToken,
  headers: { "Idempotency-Key": `chaos-ord3-${runId}` },
  body: { productId, quantity: 1 },
});
assert.equal(order3.status, 201);
await waitForPayment(buyerToken, order3.payload.data.id, "captured");

const finalInv = await api(`/stock/products/${productId}`, { token: adminToken });
assert.deepEqual(
  {
    initial: finalInv.payload.data.initial,
    available: finalInv.payload.data.available,
    reserved: finalInv.payload.data.reserved,
    sold: finalInv.payload.data.sold,
  },
  { initial: 10, available: 4, reserved: 0, sold: 6 },
);

console.log(JSON.stringify({
  result: "ALL_CHAOS_DRILLS_PASSED",
  productId,
  drills: {
    traceAndAsyncPayment: "PASS",
    redisAofRestart: { status: "PASS", recoveryMs: redisRecoveryMs },
    orderServiceRestart: { status: "PASS", recoveryMs: orderRecoveryMs },
    missingKeyReconciliation: "PASS",
  },
  finalInventory: finalInv.payload.data,
}, null, 2));
