import { AsyncHandler } from "../utils/async-handler.js";
import { ApiError } from "../utils/api-error.js";
import { ApiResponse } from "../utils/api-response.js";
import { config } from "../config/config.js";
import { serviceRequest, trustedHeaders } from "../utils/service-client.js";
import { traceHeaders } from "../utils/telemetry.js";
import { getSaleSchedule, setSaleSchedule } from "../services/fast-engine.service.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const initializeStockProxy = AsyncHandler(async (req, res) => {
  const response = await serviceRequest(
    `${config.stockServiceUrl}/products/${encodeURIComponent(req.params.productId)}`,
    { method: "PUT", headers: { ...trustedHeaders(req.user), ...traceHeaders(req) }, body: req.body },
  );
  return res.status(response.status).json(response.data);
});

const getCurrentStockProxy = AsyncHandler(async (req, res) => {
  const response = await serviceRequest(
    `${config.stockServiceUrl}/products/${encodeURIComponent(req.params.productId)}`,
    { headers: { ...trustedHeaders(req.user), ...traceHeaders(req) } },
  );
  return res.status(response.status).json(response.data);
});

const reconcileStockProxy = AsyncHandler(async (req, res) => {
  const productId = encodeURIComponent(req.params.productId);
  const headers = { ...trustedHeaders(req.user), ...traceHeaders(req) };
  const durable = await serviceRequest(`${config.orderServiceUrl}/reconciliation/${productId}`, {
    headers,
  });
  if (durable.status !== 200) return res.status(durable.status).json(durable.data);
  const soldQuantity = durable.data?.data?.confirmedSoldQuantity;
  if (!Number.isSafeInteger(soldQuantity) || soldQuantity < 0) {
    return res.status(502).json({
      success: false,
      statusCode: 502,
      message: "Invalid reconciliation totals from order service",
    });
  }
  const response = await serviceRequest(`${config.stockServiceUrl}/products/${productId}/reconcile`, {
    method: "POST",
    headers,
    body: {
      totalQuantity: req.body?.totalQuantity,
      soldQuantity,
    },
  });
  return res.status(response.status).json(response.data);
});

const setSaleScheduleHandler = AsyncHandler(async (req, res) => {
  const { productId } = req.params;
  if (!SAFE_ID.test(productId)) throw new ApiError(400, "Invalid productId");
  const startsAt = req.body?.startsAt ? Number(req.body.startsAt) : 0;
  const endsAt = req.body?.endsAt ? Number(req.body.endsAt) : 0;
  const maxPerUser = req.body?.maxPerUser ? Number(req.body.maxPerUser) : 0;
  const queueRequired = Boolean(req.body?.queueRequired);
  if (startsAt < 0 || endsAt < 0 || (startsAt > 0 && endsAt > 0 && endsAt <= startsAt)) {
    throw new ApiError(400, "Invalid sale schedule window");
  }
  if (!Number.isInteger(maxPerUser) || maxPerUser < 0 || maxPerUser > 1000) {
    throw new ApiError(400, "maxPerUser must be an integer between 0 and 1000");
  }
  const data = await setSaleSchedule(productId, { startsAt, endsAt, maxPerUser, queueRequired });
  return res.status(200).json(new ApiResponse(200, data, "Sale schedule updated"));
});

const getSaleScheduleHandler = AsyncHandler(async (req, res) => {
  const { productId } = req.params;
  if (!SAFE_ID.test(productId)) throw new ApiError(400, "Invalid productId");
  const data = await getSaleSchedule(productId);
  return res.status(200).json(new ApiResponse(200, data, "Sale schedule fetched"));
});

export {
  getCurrentStockProxy,
  getSaleScheduleHandler,
  initializeStockProxy,
  reconcileStockProxy,
  setSaleScheduleHandler,
};
