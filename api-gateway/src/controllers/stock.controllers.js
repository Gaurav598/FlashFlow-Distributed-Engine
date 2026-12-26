import { AsyncHandler } from "../utils/async-handler.js";
import { config } from "../config/config.js";
import { serviceRequest, trustedHeaders } from "../utils/service-client.js";
import { traceHeaders } from "../utils/telemetry.js";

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

export { initializeStockProxy, getCurrentStockProxy, reconcileStockProxy };
