import { AsyncHandler } from "../utils/async-handler.js";
import { ApiError } from "../utils/api-error.js";
import { ApiResponse } from "../utils/api-response.js";
import { config } from "../config/config.js";
import { serviceRequest, trustedHeaders } from "../utils/service-client.js";
import { traceHeaders } from "../utils/telemetry.js";
import { executeFastOrder, getEngineMode } from "../services/fast-engine.service.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const MAX_QTY = Number(process.env.MAX_ORDER_QUANTITY || 100);

async function proxy(req, res, path, method = "GET") {
  const response = await serviceRequest(`${config.orderServiceUrl}${path}`, {
    method,
    headers: {
      ...trustedHeaders(req.user),
      ...traceHeaders(req),
      ...(req.get("idempotency-key") ? { "idempotency-key": req.get("idempotency-key") } : {}),
    },
    body: method === "GET" ? undefined : req.body,
  });
  return res.status(response.status).json(response.data);
}

async function handleFastOrder(req, res) {
  const userId = String(req.user.sub || req.user._id);
  const { productId, quantity } = req.body || {};
  const key = req.get("idempotency-key");

  if (typeof productId !== "string" || !SAFE_ID.test(productId)) {
    throw new ApiError(400, "productId must be a safe identifier");
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > MAX_QTY) {
    throw new ApiError(400, `quantity must be an integer between 1 and ${MAX_QTY}`);
  }
  if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) {
    throw new ApiError(400, "Idempotency-Key must be 8-128 safe characters");
  }

  const result = await executeFastOrder({
    userId,
    productId,
    quantity,
    idempotencyKey: key,
    traceId: req.context?.traceId || "",
  });

  if (result.code === "COMMITTED") {
    return res.status(202).json(new ApiResponse(202, {
      id: result.orderId,
      productId,
      quantity,
      status: "confirmed",
      mode: "fast",
      remainingStock: result.remainingStock,
      traceId: req.context?.traceId || undefined,
    }, "Order reserved on fast path"));
  }
  if (result.code === "DUPLICATE") {
    return res.status(200).json(new ApiResponse(200, {
      id: result.orderId,
      productId,
      quantity,
      status: "confirmed",
      mode: "fast",
      duplicate: true,
      remainingStock: result.remainingStock,
    }, "Existing order returned"));
  }
  if (result.code === "REDIS_UNAVAILABLE") {
    throw new ApiError(503, "Inventory engine temporarily unavailable");
  }
  if (result.code === "QUEUE_REQUIRED") {
    return res.status(429).json(new ApiResponse(429, {
      code: "QUEUE_REQUIRED",
      status: "rejected",
      terminalReason: "QUEUE_REQUIRED",
    }, "Virtual waiting room pass required — join /api/v1/queue/:productId/join first"));
  }
  if (result.code === "INVALID_QUANTITY") {
    throw new ApiError(400, "Invalid quantity");
  }

  return res.status(409).json(new ApiResponse(409, {
    productId,
    quantity,
    status: "rejected",
    mode: "fast",
    terminalReason: result.code,
    ...(result.startsInMs !== undefined ? { startsInMs: result.startsInMs } : {}),
    ...(result.maxPerUser !== undefined ? { maxPerUser: result.maxPerUser } : {}),
  }, result.code));
}

const createOrderProxy = AsyncHandler(async (req, res) => {
  if (config.admissionEnabled) {
    const admission = await serviceRequest(`${config.stockServiceUrl}/admission/orders`, {
      method: "POST",
      headers: { ...trustedHeaders(req.user), ...traceHeaders(req) },
      body: { userId: String(req.user.sub || req.user._id) },
    });
    if (admission.status !== 200) {
      const retryAfter = admission.headers.get("retry-after");
      if (retryAfter) res.setHeader("Retry-After", retryAfter);
      return res.status(admission.status).json(admission.data);
    }
  }

  const headerMode = (req.get("x-engine-mode") || "").toLowerCase();
  const mode = headerMode === "fast" || headerMode === "sync" ? headerMode : await getEngineMode();
  if (mode === "fast") {
    return handleFastOrder(req, res);
  }
  return proxy(req, res, "/", "POST");
});

const createFastOrderDirect = AsyncHandler((req, res) => handleFastOrder(req, res));
const listOrdersProxy = AsyncHandler((req, res) => proxy(req, res, "/"));
const getOrderProxy = AsyncHandler((req, res) => proxy(req, res, `/${encodeURIComponent(req.params.orderId)}`));
const cancelOrderProxy = AsyncHandler((req, res) => proxy(req, res,
  `/${encodeURIComponent(req.params.orderId)}/cancel`, "POST"));
const getOrderEventsProxy = AsyncHandler((req, res) => proxy(req, res, "/events/stream"));
const resetClusterProxy = AsyncHandler((req, res) => proxy(req, res, "/admin/reset", "POST"));
const getReconciliationProxy = AsyncHandler((req, res) => proxy(req, res,
  `/reconciliation/${encodeURIComponent(req.params.productId)}`));

export {
  cancelOrderProxy,
  createFastOrderDirect,
  createOrderProxy,
  getOrderEventsProxy,
  getOrderProxy,
  getReconciliationProxy,
  listOrdersProxy,
  resetClusterProxy,
};
