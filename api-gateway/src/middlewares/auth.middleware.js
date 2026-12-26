import { ApiError } from "../utils/api-error.js";
import { config } from "../config/config.js";
import jwt from "jsonwebtoken";

const JWT_CACHE_MAX = 65536;
const verifiedTokenCache = new Map();

function extractBearerToken(headerValue) {
  if (typeof headerValue !== "string") return null;
  if (headerValue.length > 7 && headerValue.slice(0, 7).toLowerCase() === "bearer ") {
    return headerValue.slice(7).trim() || null;
  }
  const match = headerValue.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export function verifyJWT(req, _res, next) {
  const token =
    req.cookies?.accessToken ||
    extractBearerToken(req.headers.authorization);

  if (!token) {
    return next(new ApiError(401, "Unauthorized request"));
  }

  delete req.headers["x-user-id"];
  delete req.headers["x-username"];
  delete req.headers["x-user-role"];

  const nowMs = Date.now();
  const cached = verifiedTokenCache.get(token);
  if (cached && cached.expMs > nowMs) {
    req.user = cached.payload;
    return next();
  }
  if (cached) verifiedTokenCache.delete(token);

  try {
    const decodedToken = jwt.verify(token, config.jwtSecret, {
      algorithms: ["HS256"],
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    });

    const expMs = typeof decodedToken.exp === "number" ? decodedToken.exp * 1000 : nowMs + 60_000;
    if (expMs > nowMs) {
      if (verifiedTokenCache.size >= JWT_CACHE_MAX) {
        const oldestKey = verifiedTokenCache.keys().next().value;
        verifiedTokenCache.delete(oldestKey);
      }
      verifiedTokenCache.set(token, { payload: decodedToken, expMs });
    }

    req.user = decodedToken;
    return next();
  } catch {
    return next(new ApiError(401, "Invalid or expired access token"));
  }
}

export function requireRole(role) {
  return function roleMiddleware(req, _res, next) {
    if (req.user?.role !== role) return next(new ApiError(403, "Forbidden"));
    return next();
  };
}
