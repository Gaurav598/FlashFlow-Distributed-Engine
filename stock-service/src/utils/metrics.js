import { createTelemetry } from "./telemetry.js";

export const telemetry = createTelemetry("stock-service");

export const stockOperationsTotal = new telemetry.client.Counter({
  name: "flashflow_stock_operations_total",
  help: "Total inventory operations by operation and outcome code",
  labelNames: ["operation", "code"],
  registers: [telemetry.register],
});

export const admissionDecisionsTotal = new telemetry.client.Counter({
  name: "flashflow_admission_decisions_total",
  help: "Total admission control decisions by outcome and reason",
  labelNames: ["outcome", "reason"],
  registers: [telemetry.register],
});
