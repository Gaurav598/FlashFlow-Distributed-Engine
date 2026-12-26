import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8080);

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

async function handleTelemetry(_req, res) {
  const [gw, auth, order, stock] = await Promise.all([
    fetchMetrics(GATEWAY_ORIGIN),
    fetchMetrics(AUTH_ORIGIN),
    fetchMetrics(ORDER_ORIGIN),
    fetchMetrics(STOCK_ORIGIN),
  ]);
  const summary = {
    gatewayRequests: sumMetric(gw, "flashflow_http_requests_total"),
    authRequests: sumMetric(auth, "flashflow_http_requests_total"),
    ordersConfirmed: sumMetric(order, "flashflow_orders_total", { status: "confirmed" }),
    ordersRejected: sumMetric(order, "flashflow_orders_total", { status: "rejected" }),
    ordersCancelled: sumMetric(order, "flashflow_orders_total", { status: "cancelled" }),
    paymentsCaptured: sumMetric(order, "flashflow_payment_outcomes_total", { status: "captured" }),
    paymentsFailed: sumMetric(order, "flashflow_payment_outcomes_total", { status: "failed" }),
    outboxPublished: sumMetric(order, "flashflow_outbox_events_total", { status: "published" }),
    admissionAdmitted: sumMetric(stock, "flashflow_admission_decisions_total", { outcome: "admitted" }),
    admissionRejected: sumMetric(stock, "flashflow_admission_decisions_total", { outcome: "rejected" }),
    stockReserved: sumMetric(stock, "flashflow_stock_operations_total", { operation: "reserve", code: "RESERVED" }),
    stockOutOfStock: sumMetric(stock, "flashflow_stock_operations_total", { operation: "reserve", code: "OUT_OF_STOCK" }),
    updatedAt: new Date().toISOString(),
  };
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ success: true, data: summary }));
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
    const outHeaders = { "Content-Type": upstream.headers.get("content-type") || "application/json" };
    for (const h of ["retry-after", "x-request-id", "x-trace-id"]) {
      const val = upstream.headers.get(h);
      if (val) outHeaders[h] = val;
    }
    const text = await upstream.text();
    res.writeHead(upstream.status, outHeaders);
    res.end(text);
  } catch (error) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, message: error.message || "Gateway unreachable" }));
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
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  if (req.url === "/health/live") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/dashboard/telemetry") {
    await handleTelemetry(req, res);
    return;
  }
  if (req.url?.startsWith("/api/")) {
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
