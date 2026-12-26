import crypto from "node:crypto";
import client from "prom-client";

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const NODE_PREFIX_HEX = crypto.randomBytes(8).toString("hex");
let fastSeq = 0;

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString("hex");
}

function fastHex16() {
  fastSeq = (fastSeq + 1) >>> 0;
  return NODE_PREFIX_HEX.slice(0, 8) + fastSeq.toString(16).padStart(8, "0");
}

function normalizeRoute(req) {
  const base = req.baseUrl || "";
  const routePath = req.route?.path;
  if (routePath) return `${base}${routePath === "/" ? "" : routePath}` || "/";
  return req.path || "/";
}

function createOtlpBatcher(serviceName) {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return () => {};
  const url = endpoint.endsWith("/v1/traces") ? endpoint : `${endpoint.replace(/\/$/, "")}/v1/traces`;
  const queue = [];
  const MAX_BUFFER = 500;
  let flushing = false;

  async function flush() {
    if (flushing || queue.length === 0) return;
    flushing = true;
    const batch = queue.splice(0, 200);
    const payload = {
      resourceSpans: [{
        resource: { attributes: [{ key: "service.name", value: { stringValue: serviceName } }] },
        scopeSpans: [{
          scope: { name: "flashflow-telemetry" },
          spans: batch.map((span) => ({
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId || undefined,
            name: `${span.method} ${span.route}`,
            kind: 2,
            startTimeUnixNano: String(span.startNano),
            endTimeUnixNano: String(span.endNano),
            attributes: [
              { key: "http.request.method", value: { stringValue: span.method } },
              { key: "http.route", value: { stringValue: span.route } },
              { key: "http.response.status_code", value: { intValue: String(span.statusCode) } },
              { key: "flashflow.request_id", value: { stringValue: span.requestId } },
            ],
            status: { code: span.statusCode >= 500 ? 2 : 1 },
          })),
        }],
      }],
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    timer.unref();
    try {
      await fetch(url, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch {
      // Best-effort telemetry export — never block business traffic
    } finally {
      clearTimeout(timer);
      flushing = false;
    }
  }

  const interval = setInterval(flush, 500);
  interval.unref();

  return (span) => {
    if (queue.length >= MAX_BUFFER) return;
    queue.push(span);
    if (queue.length >= 200) flush();
  };
}

export function createTelemetry(serviceName) {
  const register = new client.Registry();
  register.setDefaultLabels({ service: serviceName });
  client.collectDefaultMetrics({ register });

  const enqueueSpan = createOtlpBatcher(serviceName);
  const sampleRateRaw = Number(process.env.OTEL_SAMPLE_RATE ?? 1);
  const sampleRate = Number.isFinite(sampleRateRaw) ? Math.min(1, Math.max(0, sampleRateRaw)) : 1;

  const httpRequestsTotal = new client.Counter({
    name: "flashflow_http_requests_total",
    help: "Total HTTP requests processed",
    labelNames: ["method", "route", "status_code"],
    registers: [register],
  });

  const httpRequestDuration = new client.Histogram({
    name: "flashflow_http_request_duration_seconds",
    help: "HTTP request duration in seconds",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [register],
  });

  function httpObservability(req, res, next) {
    const incomingId = req.headers["x-request-id"];
    const incomingTp = req.headers.traceparent;
    const tpMatch = incomingTp ? TRACEPARENT_RE.exec(incomingTp) : null;
    const sampled = tpMatch
      ? (parseInt(tpMatch[3], 16) & 1) === 1
      : (sampleRate >= 1 || Math.random() < sampleRate);

    const spanId = sampled ? randomHex(8) : fastHex16();
    const traceId = tpMatch ? tpMatch[1].toLowerCase() : (sampled ? randomHex(16) : `${NODE_PREFIX_HEX}${spanId}`);
    const parentSpanId = tpMatch ? tpMatch[2].toLowerCase() : null;
    const requestId = incomingId && REQUEST_ID_RE.test(incomingId) ? incomingId : traceId;
    const traceparent = `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;

    req.context = { requestId, traceId, spanId, parentSpanId, traceparent, sampled };
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("X-Trace-Id", traceId);

    const startMs = Date.now();
    const startHr = process.hrtime.bigint();

    res.on("finish", () => {
      const elapsedNano = process.hrtime.bigint() - startHr;
      const durationSec = Number(elapsedNano) / 1e9;
      const route = normalizeRoute(req);
      const statusCode = String(res.statusCode);
      httpRequestsTotal.inc({ method: req.method, route, status_code: statusCode });
      httpRequestDuration.observe({ method: req.method, route, status_code: statusCode }, durationSec);

      const isProbe = route === "/health/live" || route === "/health/ready" || route === "/metrics";
      if (!isProbe || res.statusCode >= 500) {
        if ((sampled || res.statusCode >= 500) && process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
          const startNano = BigInt(startMs) * 1_000_000n;
          enqueueSpan({
            traceId,
            spanId,
            parentSpanId,
            requestId,
            method: req.method,
            route,
            statusCode: res.statusCode,
            startNano,
            endNano: startNano + elapsedNano,
          });
        }
        const logMode = process.env.LOG_REQUESTS;
        const shouldLog = logMode === "false"
          ? false
          : logMode === "error"
            ? res.statusCode >= 500
            : true;
        if (shouldLog) {
          console.log(JSON.stringify({
            ts: new Date().toISOString(),
            service: serviceName,
            requestId,
            traceId,
            spanId,
            method: req.method,
            route,
            status: res.statusCode,
            durationMs: Number((durationSec * 1000).toFixed(2)),
          }));
        }
      }
    });

    next();
  }

  async function metricsHandler(_req, res) {
    res.set("Content-Type", register.contentType);
    res.status(200).send(await register.metrics());
  }

  return { register, client, httpObservability, metricsHandler };
}

export function traceHeaders(req) {
  if (!req?.context) return {};
  return {
    "x-request-id": req.context.requestId,
    traceparent: req.context.traceparent,
  };
}
