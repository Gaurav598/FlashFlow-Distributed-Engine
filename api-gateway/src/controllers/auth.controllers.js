import { AsyncHandler } from "../utils/async-handler.js";
import { config } from "../config/config.js";
import { serviceRequest } from "../utils/service-client.js";
import { traceHeaders } from "../utils/telemetry.js";

const registerProxy = AsyncHandler(async (req, res) => {
  const response = await serviceRequest(`${config.authServiceUrl}/register`, {
    method: "POST",
    headers: traceHeaders(req),
    body: req.body,
  });
  return res.status(response.status).json(response.data);
});

const loginProxy = AsyncHandler(async (req, res) => {
  const response = await serviceRequest(`${config.authServiceUrl}/login`, {
    method: "POST",
    headers: traceHeaders(req),
    body: req.body,
  });
  const cookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  if (cookies.length > 0) res.setHeader("Set-Cookie", cookies);
  return res.status(response.status).json(response.data);
});

export { registerProxy, loginProxy };
