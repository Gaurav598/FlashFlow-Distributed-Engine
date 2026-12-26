import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8080);
const ADMISSION_ENABLED = process.env.ADMISSION_ENABLED === "true";

const GATEWAY_ORIGIN = (process.env.GATEWAY_ORIGIN || "http://api-gateway:3000").replace(/\/$/, "");
const AUTH_ORIGIN = (process.env.AUTH_ORIGIN || "http://auth-service:3001").replace(/\/$/, "");
const STOCK_ORIGIN = (process.env.STOCK_ORIGIN || "http://stock-service:3002").replace(/\/$/, "");
const ORDER_ORIGIN = (process.env.ORDER_ORIGIN || "http://order-service:3003").replace(/\/$/, "");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

let simulationRunning = false;

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function sumMetric(text, name, labelFilter = {}) {
  let total = 0;
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#") || !line.startsWith(name)) continue;
    const match = line.match(/^([a-zA-Z0-9_:]+)(?:\{([^}]*)\})?\s+([0-9.eE+-]+)$/);
    if (!match || match[1] !== name) continue;
    const labelsRaw = match[2] || "";
    const labels = {};
    for (const pair of labelsRaw.split(",").filter(Boolean)) {
      const idx = pair.indexOf("=");
      if (idx > 0) labels[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim().replace(/^"|"$/g, "");
    }
    const ok = Object.entries(labelFilter).every(([k, v]) => labels[k] === v);
    if (ok) total += Number(match[3]) || 0;
  }
  return total;
}

function extractAuthHeaders(req) {
  const adminToken = req.headers["x-dashboard-admin-token"];
  const authHeader = adminToken
    ? `Bearer ${String(adminToken).replace(/^Bearer\s+/i, "").trim()}`
    : req.headers.authorization;
  const cookieHeader = req.headers.cookie;
  const headers = {};
  if (authHeader) headers.authorization = authHeader;
  if (cookieHeader && !authHeader) headers.cookie = cookieHeader;
  return headers;
}

async function fetchMetrics(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${url}/metrics`, { signal: controller.signal });
    return res.ok ? await res.text() : "";
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function gatewayJson(apiPath, { method = "GET", headers = {}, body, timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();
  try {
    const res = await fetch(`${GATEWAY_ORIGIN}${apiPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    return { status: res.status, payload, latencyMs: performance.now() - start, ok: res.ok };
  } catch (error) {
    return { status: 503, payload: { message: error.message }, latencyMs: performance.now() - start, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// Fast zero-DB stateless JWT + role="admin" check via api-gateway.
async function verifyAdminSession(req) {
  const headers = extractAuthHeaders(req);
  if (!headers.authorization && !headers.cookie) {
    return { ok: false, status: 401, message: "Admin sign-in required" };
  }
  const result = await gatewayJson("/api/v1/system/admin-check", { headers, timeoutMs: 2500 });
  if (!result.ok) {
    return {
      ok: false,
      status: result.status === 403 ? 403 : result.status === 503 ? 503 : 401,
      message: result.payload?.message || "Admin authentication required",
    };
  }
  return { ok: true, authHeaders: headers, user: result.payload?.data };
}

async function handleTelemetry(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }

  const [streamRes, gw, authMetrics, order, stock] = await Promise.all([
    gatewayJson("/api/v1/orders/events/stream", { headers: auth.authHeaders, timeoutMs: 5000 }),
    fetchMetrics(GATEWAY_ORIGIN),
    fetchMetrics(AUTH_ORIGIN),
    fetchMetrics(ORDER_ORIGIN),
    fetchMetrics(STOCK_ORIGIN),
  ]);

  const snap = streamRes.ok ? (streamRes.payload?.data || {}) : {};
  const durableOrders = snap.orderCounts || {};
  const durablePayments = snap.paymentCounts || {};
  const durableOutbox = snap.outboxCounts || {};

  const summary = {
    source: "mongodb+prometheus",
    admissionEnabled: ADMISSION_ENABLED,
    ordersConfirmed: durableOrders.confirmed ?? sumMetric(order, "flashflow_orders_total", { status: "confirmed" }),
    ordersRejected: durableOrders.rejected ?? sumMetric(order, "flashflow_orders_total", { status: "rejected" }),
    ordersCancelled: durableOrders.cancelled ?? sumMetric(order, "flashflow_orders_total", { status: "cancelled" }),
    ordersInFlight: (durableOrders.pending || 0) + (durableOrders.reserved || 0) + (durableOrders.cancel_pending || 0),
    legacyConfirmed: durableOrders.legacyConfirmed ?? 0,
    paymentsCaptured: durablePayments.captured ?? sumMetric(order, "flashflow_payment_outcomes_total", { status: "captured" }),
    paymentsPending: durablePayments.pending ?? 0,
    paymentsFailed: durablePayments.failed ?? sumMetric(order, "flashflow_payment_outcomes_total", { status: "failed" }),
    outboxPublished: durableOutbox.published ?? sumMetric(order, "flashflow_outbox_events_total", { status: "published" }),
    outboxPending: durableOutbox.pending ?? 0,
    outboxDeadLetter: durableOutbox.dead_letter ?? 0,
    streamKey: snap.streamKey || "ff:events:orders",
    paymentStreamKey: snap.paymentStreamKey || "ff:events:payments",
    fastStreamKey: snap.fastStreamKey || "ff:events:fast-orders",
    streamLength: snap.streamLength ?? 0,
    paymentStreamLength: snap.paymentStreamLength ?? 0,
    fastStreamLength: snap.fastStreamLength ?? 0,
    recentEvents: snap.recentEvents || [],
    admissionAdmitted: sumMetric(stock, "flashflow_admission_decisions_total", { outcome: "admitted" }),
    admissionRejected: sumMetric(stock, "flashflow_admission_decisions_total", { outcome: "rejected" }),
    gatewayRequests: sumMetric(gw, "flashflow_http_requests_total"),
    authRequests: sumMetric(authMetrics, "flashflow_http_requests_total"),
    updatedAt: new Date().toISOString(),
  };

  sendJson(res, 200, { success: true, data: summary });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32 * 1024) throw new Error("Body too large");
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

async function provisionBuyers(count, runId) {
  const password = "sim-buyer-password-123";
  const indices = Array.from({ length: count }, (_, i) => i);
  const tokens = await runPool(indices, 5, async (i) => {
    const email = `sim-${runId}-${i}@flashflow.local`;
    const username = `sim_${runId}_${i}`;
    await gatewayJson("/api/v1/auth/register", {
      method: "POST",
      body: { email, username, password },
    });
    const login = await gatewayJson("/api/v1/auth/login", {
      method: "POST",
      body: { email, password },
    });
    return login.ok ? login.payload?.data?.accessToken : null;
  });
  return tokens.filter(Boolean);
}

async function handleSimulateFlashSale(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }
  if (simulationRunning) {
    return sendJson(res, 409, { success: false, message: "A simulation is already running. Please wait." });
  }

  let body = {};
  try {
    const raw = await readBody(req);
    body = raw ? JSON.parse(raw.toString("utf8")) : {};
  } catch {
    return sendJson(res, 400, { success: false, message: "Invalid JSON body" });
  }

  const buyers = Number(body.buyers);
  const stock = Number(body.stock);
  const userPool = Number(body.userPool);
  const durationSec = body.durationSec === undefined || body.durationSec === "" ? 0 : Number(body.durationSec);
  const engineMode = body.engineMode === "fast" || body.engineMode === "sync" ? body.engineMode : "";
  const maxBuyers = engineMode === "fast" ? 25_000 : 5_000;
  const workerConcurrency = engineMode === "fast" ? 100 : 40;

  if (!Number.isInteger(stock) || stock < 1 || stock > 100_000) {
    return sendJson(res, 400, { success: false, message: "Stock must be an integer between 1 and 100,000." });
  }
  if (!Number.isInteger(userPool) || userPool < 1 || userPool > 50) {
    return sendJson(res, 400, { success: false, message: "User Pool must be an integer between 1 and 50 (each user triggers bcrypt signup + login)." });
  }
  if (!Number.isInteger(durationSec) || (durationSec !== 0 && (durationSec < 5 || durationSec > 120))) {
    return sendJson(res, 400, { success: false, message: "Duration must be 0 (fixed buyers mode) or an integer between 5 and 120 seconds." });
  }
  if (durationSec === 0 && (!Number.isInteger(buyers) || buyers < 5 || buyers > maxBuyers)) {
    return sendJson(res, 400, {
      success: false,
      message: `Buyers must be an integer between 5 and ${maxBuyers.toLocaleString()} in ${engineMode || "default"} dashboard mode (use k6 in terminal for 600k+ requests).`,
    });
  }

  simulationRunning = true;
  try {
    const runId = Date.now();
    const productId = `flash-${runId}`;

    const init = await gatewayJson(`/api/v1/stock/products/${productId}`, {
      method: "PUT",
      headers: auth.authHeaders,
      body: { quantity: stock },
    });
    if (!init.ok) {
      return sendJson(res, init.status, { success: false, message: init.payload?.message || "Failed to initialize stock" });
    }

    const tokens = await provisionBuyers(userPool, runId);
    if (!tokens.length) {
      return sendJson(res, 500, { success: false, message: "Could not provision simulation buyers" });
    }

    const modeHeader = engineMode ? { "x-engine-mode": engineMode } : {};
    const waveStart = performance.now();
    let results;
    if (durationSec > 0) {
      const deadline = Date.now() + durationSec * 1000;
      const collected = [];
      let seq = 0;
      const workers = Array.from({ length: workerConcurrency }, async () => {
        while (Date.now() < deadline) {
          const i = seq;
          seq += 1;
          const r = await gatewayJson("/api/v1/orders", {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokens[i % tokens.length]}`,
              "idempotency-key": `sim-${runId}-${i}`,
              ...modeHeader,
            },
            body: { productId, quantity: 1 },
            timeoutMs: 10_000,
          });
          collected.push(r);
        }
      });
      await Promise.all(workers);
      results = collected;
    } else {
      const jobs = Array.from({ length: buyers }, (_, i) => i);
      results = await runPool(jobs, workerConcurrency, (i) =>
        gatewayJson("/api/v1/orders", {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens[i % tokens.length]}`,
            "idempotency-key": `sim-${runId}-${i}`,
            ...modeHeader,
          },
          body: { productId, quantity: 1 },
          timeoutMs: 10_000,
        }),
      );
    }
    const durationMs = Math.max(1, Math.round(performance.now() - waveStart));
    const totalSent = results.length;

    const counts = { confirmed: 0, rejected: 0, rateLimited: 0, pending: 0, unexpected: 0 };
    const latencies = [];
    for (const r of results) {
      latencies.push(r.latencyMs);
      if (r.status === 429) counts.rateLimited += 1;
      else if (r.payload?.data?.status === "confirmed") counts.confirmed += 1;
      else if (r.payload?.data?.status === "rejected" || r.status === 409) counts.rejected += 1;
      else if (r.status === 202) counts.pending += 1;
      else counts.unexpected += 1;
    }
    latencies.sort((a, b) => a - b);

    const inv = await gatewayJson(`/api/v1/stock/products/${productId}`, { headers: auth.authHeaders });
    const d = inv.payload?.data;
    const invariantOk = Boolean(d && d.initial === d.available + d.reserved + d.sold && d.sold <= stock);

    return sendJson(res, 200, {
      success: true,
      data: {
        mode: durationSec > 0 ? "timed-flash-sale" : "flash-sale",
        engineMode: engineMode || "cluster-default",
        productId,
        buyers: totalSent,
        requestedDurationSec: durationSec || null,
        stock,
        userPool: tokens.length,
        durationMs,
        rps: Number(((totalSent / durationMs) * 1000).toFixed(1)),
        latency: {
          avgMs: Number((latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)).toFixed(1)),
          p50Ms: percentile(latencies, 50),
          p95Ms: percentile(latencies, 95),
          maxMs: Number((latencies[latencies.length - 1] || 0).toFixed(1)),
        },
        counts,
        finalInventory: d ? { initial: d.initial, available: d.available, reserved: d.reserved, sold: d.sold } : null,
        zeroOversellInvariant: invariantOk ? "PASS" : "FAIL",
      },
    });
  } finally {
    simulationRunning = false;
  }
}

async function handleSimulateDuplicates(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }
  if (simulationRunning) {
    return sendJson(res, 409, { success: false, message: "A simulation is already running. Please wait." });
  }

  simulationRunning = true;
  try {
    const runId = Date.now();
    const productId = `dup-${runId}`;
    await gatewayJson(`/api/v1/stock/products/${productId}`, {
      method: "PUT",
      headers: auth.authHeaders,
      body: { quantity: 5 },
    });

    const [token] = await provisionBuyers(1, runId);
    if (!token) {
      return sendJson(res, 500, { success: false, message: "Could not provision buyer" });
    }

    const key = `dup-storm-${runId}`;
    const waveStart = performance.now();
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        gatewayJson("/api/v1/orders", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
          body: { productId, quantity: 1 },
          timeoutMs: 10_000,
        }),
      ),
    );
    const durationMs = Math.max(1, Math.round(performance.now() - waveStart));

    const orderIds = [...new Set(results.map((r) => r.payload?.data?.id).filter(Boolean))];
    const httpStatuses = results.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    const inv = await gatewayJson(`/api/v1/stock/products/${productId}`, { headers: auth.authHeaders });
    const d = inv.payload?.data;
    const passed = orderIds.length === 1 && d?.sold === 1;

    return sendJson(res, 200, {
      success: true,
      data: {
        mode: "duplicate-storm",
        productId,
        durationMs,
        requestsSent: 20,
        uniqueOrderIds: orderIds,
        httpStatuses,
        soldUnits: d?.sold ?? 0,
        finalInventory: d ? { initial: d.initial, available: d.available, reserved: d.reserved, sold: d.sold } : null,
        idempotencyCheck: passed ? "PASS" : "FAIL",
      },
    });
  } finally {
    simulationRunning = false;
  }
}

async function proxyApi(req, res) {
  const cleanUrl = (req.url || "/").split("?")[0];
  const isLoginRoute = req.method === "POST" && cleanUrl === "/api/v1/auth/login";

  if (!isLoginRoute) {
    const auth = await verifyAdminSession(req);
    if (!auth.ok) {
      return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
    }
  }

  const target = `${GATEWAY_ORIGIN}${req.url}`;
  const headers = {};
  for (const key of ["content-type", "authorization", "idempotency-key", "x-engine-mode", "x-request-id", "traceparent", "cookie"]) {
    if (req.headers[key]) headers[key] = req.headers[key];
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const body = ["GET", "HEAD"].includes(req.method) ? undefined : await readBody(req);
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      signal: controller.signal,
    });
    const outHeaders = {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
      "Cache-Control": "no-store",
    };
    for (const h of ["retry-after", "x-request-id", "x-trace-id"]) {
      const val = upstream.headers.get(h);
      if (val) outHeaders[h] = val;
    }
    const text = await upstream.text();
    res.writeHead(upstream.status, outHeaders);
    res.end(text);
  } catch (error) {
    sendJson(res, 502, { success: false, message: error.message || "Gateway unreachable" });
  } finally {
    clearTimeout(timer);
  }
}

async function serveStatic(req, res) {
  const cleanPath = (req.url || "/").split("?")[0];
  const filePath = path.join(PUBLIC_DIR, cleanPath === "/" ? "index.html" : cleanPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  try {
    const content = await fs.readFile(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  const cleanUrl = (req.url || "/").split("?")[0];
  if (cleanUrl === "/health/live") return sendJson(res, 200, { status: "ok" });
  if (cleanUrl === "/dashboard/telemetry") return handleTelemetry(req, res);
  if (cleanUrl === "/dashboard/simulate/flash-sale" && req.method === "POST") {
    return handleSimulateFlashSale(req, res);
  }
  if (cleanUrl === "/dashboard/simulate/duplicate-storm" && req.method === "POST") {
    return handleSimulateDuplicates(req, res);
  }
  if (cleanUrl.startsWith("/api/")) return proxyApi(req, res);
  return serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`FlashFlow Control Dashboard running on port : ${PORT}`);
});

function shutdown(signal) {
  console.log(`${signal} received; stopping dashboard`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
