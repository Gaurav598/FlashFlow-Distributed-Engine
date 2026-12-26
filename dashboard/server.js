import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8080);
const ADMISSION_ENABLED = process.env.ADMISSION_ENABLED === "true";
const JWT_SECRET = process.env.ACCESS_TOKEN_SECRET || "";
const JWT_ISSUER = process.env.JWT_ISSUER || "flashflow-auth";
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || "flashflow-api";

const GATEWAY_ORIGIN = (process.env.GATEWAY_ORIGIN || "http://load-balancer").replace(/\/$/, "");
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

const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

let activeSim = null;
let activeChild = null;

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

// DEMO-ONLY LOAD GENERATOR: Mints HS256 JWTs in memory solely so bundled k6 can benchmark
// the order/inventory hot path with 40,000+ unique buyer identities without spending minutes on bcrypt.
// Never pass ACCESS_TOKEN_SECRET to a UI/dashboard container in production.
function mintSimToken(userId, nowSec) {
  const payloadB64 = Buffer.from(JSON.stringify({
    sub: userId,
    _id: userId,
    role: "user",
    iss: JWT_ISSUER,
    aud: JWT_AUDIENCE,
    iat: nowSec,
    exp: nowSec + 3600,
  })).toString("base64url");
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(signingInput).digest("base64url");
  return `${signingInput}.${sig}`;
}

async function writeSimTokensFile(count, runId, filePath) {
  const nowSec = Math.floor(Date.now() / 1000);
  const chunks = [];
  for (let i = 0; i < count; i += 1) {
    chunks.push(mintSimToken(`sim-${runId}-${i}`, nowSec));
  }
  await fs.writeFile(filePath, `${chunks.join("\n")}\n`, "utf8");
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

  const [streamRes, order, stock] = await Promise.all([
    gatewayJson("/api/v1/orders/events/stream", { headers: auth.authHeaders, timeoutMs: 5000 }),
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
    admissionRejected: sumMetric(stock, "flashflow_admission_decisions_total", { outcome: "rejected" }),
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

async function runK6FlashSale({ runId, productId, buyers, stock, userPool, durationSec, engineMode, authHeaders }) {
  const tokenFile = `/tmp/ff-sim-tokens-${runId}.txt`;
  const summaryFile = `/tmp/ff-sim-summary-${runId}.json`;

  try {
    activeSim.phase = "minting-users";
    const mintStart = performance.now();
    await writeSimTokensFile(userPool, runId, tokenFile);
    activeSim.mintMs = Math.round(performance.now() - mintStart);

    const vus = engineMode === "fast"
      ? (buyers >= 50_000 || durationSec > 0 ? 200 : buyers >= 5_000 ? 120 : 60)
      : Math.min(60, Math.max(10, Math.floor(buyers / 5)));

    activeSim.phase = "running";
    activeSim.vus = vus;
    activeSim.waveStartedAt = Date.now();

    const child = spawn("k6", ["run", "--no-color", path.join(__dirname, "sim-k6.js")], {
      env: {
        ...process.env,
        BASE_URL: `${GATEWAY_ORIGIN}/api/v1`,
        PRODUCT_ID: productId,
        RUN_ID: String(runId),
        ENGINE_MODE: engineMode,
        ITERATIONS: String(buyers),
        DURATION_SEC: String(durationSec),
        VUS: String(vus),
        TOKEN_FILE: tokenFile,
        SUMMARY_FILE: summaryFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = child;

    let stderrTail = "";
    const parseProgress = (chunk) => {
      const text = chunk.toString("utf8");
      const iterMatch = text.match(/(\d+)\s+complete/i) || text.match(/(\d+)\/\d+\s+shared iters/i);
      if (iterMatch) {
        const completed = Number(iterMatch[1]) || 0;
        if (completed > activeSim.liveCompleted) {
          activeSim.liveCompleted = completed;
          const elapsedSec = Math.max(0.1, (Date.now() - activeSim.waveStartedAt) / 1000);
          activeSim.liveRps = Number((completed / elapsedSec).toFixed(1));
        }
      }
    };
    child.stdout.on("data", parseProgress);
    child.stderr.on("data", (chunk) => {
      parseProgress(chunk);
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    const exitCode = await new Promise((resolve) => {
      child.on("close", (code) => resolve(code ?? 1));
      child.on("error", () => resolve(1));
    });
    activeChild = null;

    if (activeSim.cancelled) {
      activeSim.phase = "cancelled";
      activeSim.running = false;
      activeSim.finishedAt = Date.now();
      return;
    }

    const durationMs = Math.max(1, Date.now() - activeSim.waveStartedAt);
    let summaryJson = null;
    try {
      const raw = await fs.readFile(summaryFile, "utf8");
      summaryJson = JSON.parse(raw);
    } catch {}

    const inv = await gatewayJson(`/api/v1/stock/products/${productId}`, { headers: authHeaders });
    const invData = inv.payload?.data || null;

    if (!summaryJson) {
      activeSim.phase = "error";
      activeSim.running = false;
      activeSim.error = stderrTail || `k6 exited with code ${exitCode}`;
      activeSim.finishedAt = Date.now();
      return;
    }

    const m = summaryJson.metrics || {};
    const totalSent = Math.round(m.iterations?.values?.count || 0);
    const rps = Number((m.http_reqs?.values?.rate || ((totalSent / durationMs) * 1000)).toFixed(1));
    const dur = m.http_req_duration?.values || {};
    const counts = {
      confirmed: Math.round(m.orders_confirmed?.values?.count || 0),
      rejected: Math.round(m.orders_rejected?.values?.count || 0),
      rateLimited: Math.round(m.orders_rate_limited?.values?.count || 0),
      pending: Math.round(m.orders_pending?.values?.count || 0),
      unexpected: Math.round(m.orders_unexpected?.values?.count || 0),
    };
    const invariantOk = Boolean(
      invData
      && invData.initial === invData.available + invData.reserved + invData.sold
      && invData.sold <= stock,
    );

    activeSim.phase = "completed";
    activeSim.running = false;
    activeSim.finishedAt = Date.now();
    activeSim.liveCompleted = totalSent;
    activeSim.liveRps = rps;
    activeSim.result = {
      mode: durationSec > 0 ? "timed-flash-sale" : "flash-sale",
      engineMode,
      productId,
      buyers: totalSent,
      requestedDurationSec: durationSec || null,
      stock,
      userPool,
      vus,
      mintUsersMs: activeSim.mintMs,
      durationMs,
      rps,
      latency: {
        avgMs: Number((dur.avg || 0).toFixed(2)),
        p50Ms: Number((dur.med || 0).toFixed(2)),
        p90Ms: Number((dur["p(90)"] || 0).toFixed(2)),
        p95Ms: Number((dur["p(95)"] || 0).toFixed(2)),
        maxMs: Number((dur.max || 0).toFixed(2)),
      },
      counts,
      finalInventory: invData
        ? { initial: invData.initial, available: invData.available, reserved: invData.reserved, sold: invData.sold }
        : null,
      zeroOversellInvariant: invariantOk ? "PASS" : "FAIL",
    };
  } catch (error) {
    activeSim.phase = "error";
    activeSim.running = false;
    activeSim.error = error.message;
    activeSim.finishedAt = Date.now();
  } finally {
    await fs.unlink(tokenFile).catch(() => {});
    await fs.unlink(summaryFile).catch(() => {});
  }
}

async function handleSimulateFlashSale(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }
  if (activeSim?.running) {
    return sendJson(res, 409, { success: false, message: "A simulation is already running. Stop it or wait for it to finish." });
  }
  if (!JWT_SECRET || JWT_SECRET.length < 32) {
    return sendJson(res, 500, { success: false, message: "Dashboard ACCESS_TOKEN_SECRET is not configured." });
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
  let engineMode = body.engineMode === "fast" || body.engineMode === "sync" ? body.engineMode : "";

  if (!engineMode) {
    const health = await gatewayJson("/api/v1/system/health", { timeoutMs: 2500 });
    engineMode = health.payload?.data?.engineMode === "fast" ? "fast" : "sync";
  }

  if (!Number.isInteger(stock) || stock < 1 || stock > 500_000) {
    return sendJson(res, 400, { success: false, message: "Stock must be an integer between 1 and 500,000." });
  }
  if (!Number.isInteger(userPool) || userPool < 1 || userPool > 100_000) {
    return sendJson(res, 400, { success: false, message: "Unique Users must be an integer between 1 and 100,000." });
  }
  if (!Number.isInteger(durationSec) || (durationSec !== 0 && (durationSec < 5 || durationSec > 120))) {
    return sendJson(res, 400, { success: false, message: "Duration must be 0 (fixed requests) or between 5 and 120 seconds." });
  }
  const maxBuyers = engineMode === "fast" ? 1_000_000 : 25_000;
  if (durationSec === 0 && (!Number.isInteger(buyers) || buyers < 10 || buyers > maxBuyers)) {
    return sendJson(res, 400, {
      success: false,
      message: `Total Requests must be between 10 and ${maxBuyers.toLocaleString()} in ${engineMode} mode.`,
    });
  }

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

  activeSim = {
    runId,
    productId,
    engineMode,
    targetRequests: durationSec > 0 ? 0 : buyers,
    durationSec,
    stock,
    userPool,
    vus: 0,
    phase: "preparing",
    running: true,
    cancelled: false,
    startedAt: Date.now(),
    waveStartedAt: 0,
    finishedAt: 0,
    mintMs: 0,
    liveCompleted: 0,
    liveRps: 0,
    error: null,
    result: null,
  };

  runK6FlashSale({ runId, productId, buyers, stock, userPool, durationSec, engineMode, authHeaders: auth.authHeaders });

  return sendJson(res, 202, {
    success: true,
    data: { runId, productId, engineMode, stock, userPool, targetRequests: buyers, durationSec, status: "running" },
  });
}

async function handleSimulateStatus(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }
  if (!activeSim) {
    return sendJson(res, 200, { success: true, data: { running: false, phase: "idle", result: null } });
  }

  let liveInventory = activeSim.result?.finalInventory || null;
  if (activeSim.running && activeSim.productId) {
    const inv = await gatewayJson(`/api/v1/stock/products/${activeSim.productId}`, {
      headers: auth.authHeaders,
      timeoutMs: 1500,
    });
    if (inv.ok && inv.payload?.data) {
      const d = inv.payload.data;
      liveInventory = { initial: d.initial, available: d.available, reserved: d.reserved, sold: d.sold };
    }
  }

  const now = Date.now();
  const elapsedMs = activeSim.running
    ? (activeSim.waveStartedAt ? now - activeSim.waveStartedAt : now - activeSim.startedAt)
    : (activeSim.result?.durationMs || (activeSim.finishedAt - activeSim.startedAt));

  return sendJson(res, 200, {
    success: true,
    data: {
      ...activeSim,
      elapsedMs: Math.max(0, elapsedMs),
      liveInventory,
    },
  });
}

async function handleSimulateStop(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }
  if (activeSim?.running) {
    activeSim.cancelled = true;
    if (activeChild) {
      try { activeChild.kill("SIGTERM"); } catch {}
    }
  }
  return sendJson(res, 200, { success: true, message: "Stop requested" });
}

async function handleSimulateDuplicates(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }
  if (activeSim?.running) {
    return sendJson(res, 409, { success: false, message: "Wait for active simulation to complete." });
  }

  const runId = Date.now();
  const productId = `dup-${runId}`;
  await gatewayJson(`/api/v1/stock/products/${productId}`, {
    method: "PUT",
    headers: auth.authHeaders,
    body: { quantity: 5 },
  });

  const token = mintSimToken(`dup-user-${runId}`, Math.floor(Date.now() / 1000));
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
}

async function handleResetAll(req, res) {
  const auth = await verifyAdminSession(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { success: false, statusCode: auth.status, message: auth.message });
  }
  if (activeSim?.running) {
    activeSim.cancelled = true;
    if (activeChild) {
      try { activeChild.kill("SIGTERM"); } catch {}
    }
  }
  const result = await gatewayJson("/api/v1/orders/admin/reset", {
    method: "POST",
    headers: auth.authHeaders,
    timeoutMs: 15_000,
  });
  if (!result.ok) {
    return sendJson(res, result.status, { success: false, message: result.payload?.message || "Reset failed" });
  }
  activeSim = null;
  return sendJson(res, 200, { success: true, data: result.payload?.data, message: "All cluster data reset to 0" });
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
  if (cleanUrl === "/dashboard/simulate/flash-sale" && req.method === "POST") return handleSimulateFlashSale(req, res);
  if (cleanUrl === "/dashboard/simulate/status" && req.method === "GET") return handleSimulateStatus(req, res);
  if (cleanUrl === "/dashboard/simulate/stop" && req.method === "POST") return handleSimulateStop(req, res);
  if (cleanUrl === "/dashboard/simulate/duplicate-storm" && req.method === "POST") return handleSimulateDuplicates(req, res);
  if (cleanUrl === "/dashboard/reset" && req.method === "POST") return handleResetAll(req, res);
  if (cleanUrl.startsWith("/api/")) return proxyApi(req, res);
  return serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`FlashFlow Control Dashboard running on port : ${PORT}`);
});

function shutdown(signal) {
  console.log(`${signal} received; stopping dashboard`);
  if (activeChild) {
    try { activeChild.kill("SIGTERM"); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
