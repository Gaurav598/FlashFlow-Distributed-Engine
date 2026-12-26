import { createTelemetry } from "./telemetry.js";

export const telemetry = createTelemetry("order-service");

export const ordersTotal = new telemetry.client.Counter({
  name: "flashflow_orders_total",
  help: "Total terminal order outcomes",
  labelNames: ["status"],
  registers: [telemetry.register],
});

export const orderSagaDuration = new telemetry.client.Histogram({
  name: "flashflow_order_saga_duration_seconds",
  help: "Order saga execution duration in seconds",
  labelNames: ["outcome"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [telemetry.register],
});

export const outboxEventsTotal = new telemetry.client.Counter({
  name: "flashflow_outbox_events_total",
  help: "Total outbox events processed by type and status",
  labelNames: ["type", "status"],
  registers: [telemetry.register],
});

export const paymentOutcomesTotal = new telemetry.client.Counter({
  name: "flashflow_payment_outcomes_total",
  help: "Total async payment consumer outcomes",
  labelNames: ["status"],
  registers: [telemetry.register],
});
