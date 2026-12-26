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

async function verifyAdminSession(req) {
  const adminToken = req.headers["x-dashboard-admin-token"];
  const authHeader = adminToken
    ? `Bearer ${String(adminToken).replace(/^Bearer\s+/i, "").trim()}`
    : req.headers.authorization;
  const cookieHeader = req.headers.cookie;

  if (!authHeader && !cookieHeader) {
    return { ok: false, status: 401, message: "Admin sign-in required" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const headers = {};
    if (authHeader) headers.authorization = authHeader;
    if (cookieHeader && !authHeader) headers.cookie = cookieHeader;
    const res = await fetch(`${GATEWAY_ORIGIN}/api/v1/orders/events/stream`, {
      headers,
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 403 ? 403 : 401,
        message: payload?.message || "Admin authentication required",
      };
    }
    return { ok: true, snapshot: payload?.data || null };
  } catch {
    return { ok: false, status: 503, message: "API Gateway unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

async function handleTelemetry(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }

  const [gw, authMetrics, order, stock] = await Promise.all([
    fetchMetrics(GATEWAY_ORIGIN),
    fetchMetrics(AUTH_ORIGIN),
    fetchMetrics(ORDER_ORIGIN),
    fetchMetrics(STOCK_ORIGIN),
  ]);

  const snap = auth.snapshot || {};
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
    streamLength: snap.streamLength ?? 0,
    paymentStreamLength: snap.paymentStreamLength ?? 0,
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
  for (const key of ["content-type", "authorization", "idempotency-key", "x-request-id", "traceparent", "cookie"]) {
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
  if (cleanUrl === "/health/live") {
    return sendJson(res, 200, { status: "ok" });
  }
  if (cleanUrl === "/dashboard/telemetry") {
    await handleTelemetry(req, res);
    return;
  }
  if (cleanUrl.startsWith("/api/")) {
    await proxyApi(req, res);
    return;
  }
  await serveStatic(req, res);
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
