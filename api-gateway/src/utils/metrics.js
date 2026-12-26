import { createTelemetry } from "./telemetry.js";

export const telemetry = createTelemetry("api-gateway");

export const fastOrdersTotal = new telemetry.client.Counter({
  name: "flashflow_fast_orders_total",
  help: "Total fast-path Redis-first order outcomes",
  labelNames: ["code"],
  registers: [telemetry.register],
});

export const circuitBreakerState = new telemetry.client.Gauge({
  name: "flashflow_circuit_breaker_state",
  help: "Circuit breaker state (0=closed, 1=half_open, 2=open)",
  labelNames: ["target"],
  registers: [telemetry.register],
});
