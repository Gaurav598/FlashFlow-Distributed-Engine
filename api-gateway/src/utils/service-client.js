import { config } from "../config/config.js";
import { ApiError } from "./api-error.js";
import { createCircuitBreaker } from "./circuit-breaker.js";
import { circuitBreakerState } from "./metrics.js";

const breakers = {
  auth: createCircuitBreaker("auth-service", { failureThreshold: 5, resetTimeoutMs: 5000, gauge: circuitBreakerState }),
  order: createCircuitBreaker("order-service", { failureThreshold: 5, resetTimeoutMs: 5000, gauge: circuitBreakerState }),
  stock: createCircuitBreaker("stock-service", { failureThreshold: 5, resetTimeoutMs: 5000, gauge: circuitBreakerState }),
};

function selectBreaker(url) {
  if (url.startsWith(config.authServiceUrl)) return breakers.auth;
  if (url.startsWith(config.orderServiceUrl)) return breakers.order;
  if (url.startsWith(config.stockServiceUrl)) return breakers.stock;
  return null;
}

export function getCircuitBreakerSnapshots() {
  return Object.values(breakers).map((b) => b.snapshot());
}

export async function serviceRequest(url, { method = "GET", body, headers = {} } = {}) {
  const breaker = selectBreaker(url);
  if (breaker && !breaker.canExecute()) {
    throw new ApiError(503, `Service temporarily unavailable (${breaker.name} circuit open)`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.requestTimeoutMs);
  try {
    const response = await fetch(url, {
      method,
      signal: controller.signal,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({
      success: false,
      statusCode: response.status,
      message: "Invalid downstream response",
    }));
    if (breaker) {
      if (response.status >= 500) breaker.recordFailure();
      else breaker.recordSuccess();
    }
    return { status: response.status, data, headers: response.headers };
  } catch {
    if (breaker) breaker.recordFailure();
    throw new ApiError(503, "A required service is unavailable");
  } finally {
    clearTimeout(timer);
  }
}

export function trustedHeaders(user) {
  return {
    "x-service-name": "gateway",
    "x-service-secret": config.gatewayServiceSecret || "",
    "x-user-id": String(user.sub || user._id),
    "x-user-role": user.role || "user",
  };
}
