import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { config } from "./config/config.js";
import { requireRole, verifyJWT } from "./middlewares/auth.middleware.js";
import { getEngineMode, setEngineMode } from "./services/fast-engine.service.js";
import { getCircuitBreakerSnapshots } from "./utils/service-client.js";
import { telemetry } from "./utils/metrics.js";
import authRoutes from "./routes/auth.routes.js";
import orderRoutes from "./routes/order.routes.js";
import stockRoutes from "./routes/stock.routes.js";
import queueRoutes from "./routes/queue.routes.js";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(cookieParser());
app.use(cors({
  origin: config.corsOrigin === "*"
    ? false
    : config.corsOrigin.split(",").map((origin) => origin.trim()).filter(Boolean),
  credentials: true,
}));
app.use((req, _res, next) => {
  delete req.headers["x-user-id"];
  delete req.headers["x-user-role"];
  delete req.headers["x-service-name"];
  delete req.headers["x-service-secret"];
  next();
});
app.use(telemetry.httpObservability);
app.get("/health/live", (_req, res) => res.status(200).json({ status: "ok" }));
app.get("/metrics", telemetry.metricsHandler);
app.get("/api/v1/system/admin-check", verifyJWT, requireRole("admin"), (req, res) => {
  res.status(200).json({
    success: true,
    statusCode: 200,
    data: { role: req.user.role, sub: String(req.user.sub || req.user._id) },
  });
});
app.get("/api/v1/system/engine-mode", verifyJWT, requireRole("admin"), async (_req, res) => {
  const mode = await getEngineMode();
  res.status(200).json({ success: true, statusCode: 200, data: { mode } });
});
app.put("/api/v1/system/engine-mode", verifyJWT, requireRole("admin"), async (req, res) => {
  const mode = req.body?.mode;
  if (mode !== "sync" && mode !== "fast") {
    return res.status(400).json({ success: false, statusCode: 400, message: "mode must be 'sync' or 'fast'" });
  }
  await setEngineMode(mode);
  res.status(200).json({ success: true, statusCode: 200, data: { mode }, message: `Engine switched to ${mode}` });
});
app.get("/api/v1/system/health", async (_req, res) => {
  async function probe(name, baseUrl) {
    const origin = new URL(baseUrl).origin;
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const r = await fetch(`${origin}/health/ready`, { signal: controller.signal });
      return { name, ok: r.ok, status: r.status, latencyMs: Date.now() - start };
    } catch {
      return { name, ok: false, status: 503, latencyMs: Date.now() - start };
    } finally {
      clearTimeout(timer);
    }
  }
  const [auth, order, stock] = await Promise.all([
    probe("auth-service", config.authServiceUrl),
    probe("order-service", config.orderServiceUrl),
    probe("stock-service", config.stockServiceUrl),
  ]);
  const allHealthy = auth.ok && order.ok && stock.ok;
  const engineMode = await getEngineMode();
  res.status(allHealthy ? 200 : 503).json({
    success: allHealthy,
    statusCode: allHealthy ? 200 : 503,
    data: {
      gateway: { name: "api-gateway", ok: true, status: 200, latencyMs: 0 },
      services: [auth, order, stock],
      circuitBreakers: getCircuitBreakerSnapshots(),
      engineMode,
      timestamp: new Date().toISOString(),
    },
  });
});
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/orders", orderRoutes);
app.use("/api/v1/stock", stockRoutes);
app.use("/api/v1/queue", queueRoutes);
app.use((_req, res) => res.status(404).json({ success: false, message: "Not found" }));
app.use((error, _req, res, _next) => {
  const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
  const message = status >= 500 ? "Gateway error" : error.message;
  if (status >= 500) console.error(error);
  res.status(status).json({ success: false, statusCode: status, message });
});

export { app };
