import { ApiError } from "../utils/api-error.js";
import { AsyncHandler } from "../utils/async-handler.js";
import { config } from "../config/config.js";
import jwt from "jsonwebtoken";

function extractBearerToken(headerValue) {
  if (typeof headerValue !== "string") return null;
  const match = headerValue.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export const verifyJWT = AsyncHandler(async (req, _res, next) => {
  const token =
    req.cookies?.accessToken ||
    extractBearerToken(req.header("Authorization"));

  if (!token) {
    throw new ApiError(401, "Unauthorized request");
  }

  // SECURITY: Strip any potentially spoofed internal trusted headers from external clients.
  // These headers are injected by the API Gateway and must never be accepted directly.
  delete req.headers["x-user-id"];
  delete req.headers["x-username"];
  delete req.headers["x-user-role"];

  try {
    const decodedToken = jwt.verify(token, config.jwtSecret, {
      algorithms: ["HS256"],
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    });

    // Store decoded payload in req.user. Downstream controllers will propagate only needed minimal identity.
    req.user = decodedToken;

    next();
  } catch {
    throw new ApiError(401, "Invalid or expired access token");
  }
});

export function requireRole(role) {
  return function roleMiddleware(req, _res, next) {
    if (req.user?.role !== role) return next(new ApiError(403, "Forbidden"));
    next();
  };
}
