import "dotenv/config";
import mongoose from "mongoose";
import connectDB from "./db/index.js";
import redis from "./db/redis.js";
import { app } from "./app.js";
import { Order } from "./models/order.model.js";
import { OutboxEvent } from "./models/outbox.model.js";
import { processNextDueOrder } from "./services/order-saga.service.js";
import {
  processFastOrderStreamBatch,
  processPaymentStreamBatch,
  recoverStrandedPendingPayments,
  relayPendingOutboxBatch,
} from "./services/outbox.service.js";

const PORT = process.env.PORT || 3003;
if (!process.env.GATEWAY_SERVICE_SECRET || process.env.GATEWAY_SERVICE_SECRET.length < 32
  || !process.env.ORDER_SERVICE_SECRET || process.env.ORDER_SERVICE_SECRET.length < 32) {
  throw new Error("GATEWAY_SERVICE_SECRET and ORDER_SERVICE_SECRET must be at least 32 characters");
}
if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required");
if (process.env.NODE_ENV === "production" && !process.env.STOCK_SERVICE_URL) {
  throw new Error("STOCK_SERVICE_URL is required in production");
}

await connectDB();
await Order.init();
await OutboxEvent.init();

const server = app.listen(PORT, () => {
  console.log(`Order Service running on port: ${PORT}`);
});

let recoveryRunning = false;
const recoveryTimer = setInterval(async () => {
  if (recoveryRunning) return;
  recoveryRunning = true;
  try {
    for (let i = 0; i < 100; i += 1) {
      const processed = await processNextDueOrder();
      if (!processed) break;
    }
  } catch (error) {
    console.error("Order recovery sweep failed:", error.message);
  } finally {
    recoveryRunning = false;
  }
}, Number(process.env.ORDER_RECOVERY_INTERVAL_MS || 1000));
recoveryTimer.unref();

let outboxRunning = false;
const outboxTimer = setInterval(async () => {
  if (outboxRunning) return;
  outboxRunning = true;
  try {
    for (let i = 0; i < 10; i += 1) {
      const published = await relayPendingOutboxBatch(100);
      if (published < 100) break;
    }
  } catch (error) {
    console.error("Outbox relay failed:", error.message);
  } finally {
    outboxRunning = false;
  }
}, Number(process.env.OUTBOX_RELAY_INTERVAL_MS || 250));
outboxTimer.unref();

let paymentRunning = false;
const paymentTimer = setInterval(async () => {
  if (paymentRunning) return;
  paymentRunning = true;
  try {
    for (let i = 0; i < 10; i += 1) {
      const processed = await processPaymentStreamBatch(100);
      if (processed < 100) break;
    }
  } catch (error) {
    console.error("Payment stream worker failed:", error.message);
  } finally {
    paymentRunning = false;
  }
}, Number(process.env.PAYMENT_WORKER_INTERVAL_MS || 250));
paymentTimer.unref();

let paymentRecoveryRunning = false;
const paymentRecoveryTimer = setInterval(async () => {
  if (paymentRecoveryRunning) return;
  paymentRecoveryRunning = true;
  try {
    for (let i = 0; i < 5; i += 1) {
      const recovered = await recoverStrandedPendingPayments(200);
      if (recovered < 200) break;
    }
  } catch (error) {
    console.error("Stranded payment recovery failed:", error.message);
  } finally {
    paymentRecoveryRunning = false;
  }
}, Number(process.env.PAYMENT_RECOVERY_INTERVAL_MS || 1000));
paymentRecoveryTimer.unref();

let fastOrdersRunning = false;
const fastOrdersTimer = setInterval(async () => {
  if (fastOrdersRunning) return;
  fastOrdersRunning = true;
  try {
    for (let i = 0; i < 10; i += 1) {
      const processed = await processFastOrderStreamBatch(500);
      if (processed < 500) break;
    }
  } catch (error) {
    console.error("Fast-order batch persister failed:", error.message);
  } finally {
    fastOrdersRunning = false;
  }
}, Number(process.env.FAST_ORDER_WORKER_INTERVAL_MS || 100));
fastOrdersTimer.unref();

async function shutdown(signal) {
  console.log(`${signal} received; draining Order Service`);
  clearInterval(recoveryTimer);
  clearInterval(outboxTimer);
  clearInterval(paymentTimer);
  clearInterval(paymentRecoveryTimer);
  clearInterval(fastOrdersTimer);
  server.close(async () => {
    if (redis) await redis.quit().catch(() => redis.disconnect());
    await mongoose.disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
