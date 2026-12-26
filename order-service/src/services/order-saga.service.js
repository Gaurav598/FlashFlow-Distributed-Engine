import { randomUUID } from "node:crypto";
import { Order } from "../models/order.model.js";
import { OrderStatusEnum, PaymentStatusEnum } from "../utils/constants.js";
import { orderSagaDuration, ordersTotal } from "../utils/metrics.js";
import { enqueueOutboxEvent } from "./outbox.service.js";
import { StockServiceError, stockClient } from "./stock.client.js";

const RECOVERABLE = [
  OrderStatusEnum.PENDING,
  OrderStatusEnum.RESERVED,
  OrderStatusEnum.CANCEL_PENDING,
];
const leaseMs = Number(process.env.ORDER_LEASE_MS || 10_000);

function retryDelay(attempts) {
  return Math.min(30_000, 250 * (2 ** Math.min(attempts, 7)));
}

function ownership(order) {
  return {
    _id: order._id,
    leaseToken: order.leaseToken,
    lockedUntil: { $gt: new Date() },
  };
}

async function ownedUpdate(order, update, extraFilter = {}) {
  const updated = await Order.findOneAndUpdate(
    { ...ownership(order), ...extraFilter },
    update,
    { returnDocument: "after" },
  );
  return updated || Order.findById(order._id);
}

async function updateTerminal(order, status, fields = {}) {
  const paymentStatus = status === OrderStatusEnum.CONFIRMED
    ? PaymentStatusEnum.PENDING
    : PaymentStatusEnum.NOT_REQUIRED;
  const updated = await ownedUpdate(order, {
    $set: {
      status,
      paymentStatus,
      lockedUntil: new Date(0),
      leaseToken: null,
      nextAttemptAt: new Date(0),
      lastError: null,
      ...fields,
    },
  });
  if (updated?.status === status) {
    ordersTotal.inc({ status });
    await enqueueOutboxEvent({
      eventId: `${updated._id}:order.${status}`,
      aggregateId: String(updated._id),
      type: `order.${status}`,
      traceId: updated.traceId || null,
      payload: {
        orderId: String(updated._id),
        userId: updated.userId,
        productId: updated.productId,
        quantity: updated.quantity,
        status,
        terminalReason: updated.terminalReason || null,
        simulatePaymentFailure: Boolean(updated.simulatePaymentFailure),
      },
    });
  }
  return updated;
}

async function scheduleRetry(order, error) {
  const safeMessage = error instanceof StockServiceError
    ? `${error.code}: ${error.message}`
    : "Unexpected order processing error";
  return ownedUpdate(order, {
    $set: {
      lockedUntil: new Date(0),
      leaseToken: null,
      lastError: safeMessage,
      nextAttemptAt: new Date(Date.now() + retryDelay(order.attempts)),
    },
  });
}

async function finishCancellation(order, trace = {}) {
  try {
    const result = await stockClient.release(order.reservationId, order.lockedUntil.getTime(), trace);
    if (["RELEASED", "EXPIRED"].includes(result.code)) {
      return updateTerminal(order, OrderStatusEnum.CANCELLED, {
        terminalReason: result.code,
        cancelledAt: new Date(),
      });
    }
    return scheduleRetry(order, new Error("Unknown release result"));
  } catch (error) {
    if (error instanceof StockServiceError && error.code === "RESERVATION_NOT_FOUND") {
      return updateTerminal(order, OrderStatusEnum.CANCELLED, {
        terminalReason: "CANCELLED_BEFORE_RESERVATION",
        cancelledAt: new Date(),
      });
    }
    if (error instanceof StockServiceError && error.code === "ALREADY_COMMITTED") {
      return updateTerminal(order, OrderStatusEnum.CONFIRMED, {
        terminalReason: null,
        confirmedAt: new Date(),
      });
    }
    return scheduleRetry(order, error);
  }
}

async function execute(order, trace = {}) {
  const startHr = process.hrtime.bigint();
  const finish = (result) => {
    const elapsedSec = Number(process.hrtime.bigint() - startHr) / 1e9;
    orderSagaDuration.observe({ outcome: result?.status || "unknown" }, elapsedSec);
    return result;
  };

  if (order.cancellationRequested || order.status === OrderStatusEnum.CANCEL_PENDING) {
    return finish(await finishCancellation(order, trace));
  }

  let reservation;
  try {
    reservation = await stockClient.reserve(order, trace);
  } catch (error) {
    if (error instanceof StockServiceError && error.code === "PRODUCT_NOT_FOUND"
      && order.status === OrderStatusEnum.RESERVED) {
      return finish(await scheduleRetry(order, error));
    }
    if (error instanceof StockServiceError && [
      "OUT_OF_STOCK",
      "PRODUCT_NOT_FOUND",
      "IDEMPOTENCY_CONFLICT",
      "RESERVATION_ID_CONFLICT",
      "SALE_NOT_STARTED",
      "SALE_ENDED",
      "USER_LIMIT_EXCEEDED",
      "QUEUE_REQUIRED",
    ].includes(error.code)) {
      return finish(await updateTerminal(order, OrderStatusEnum.REJECTED, {
        terminalReason: error.code,
      }));
    }
    return finish(await scheduleRetry(order, error));
  }

  if (["RELEASED", "EXPIRED"].includes(reservation?.state)) {
    return finish(await updateTerminal(order, OrderStatusEnum.REJECTED, {
      terminalReason: `RESERVATION_${reservation.state}`,
    }));
  }
  if (reservation?.state === "COMMITTED") {
    return finish(await updateTerminal(order, OrderStatusEnum.CONFIRMED, { confirmedAt: new Date() }));
  }
  if (reservation?.state !== "RESERVED") {
    return finish(await scheduleRetry(order, new Error("Unexpected reservation state")));
  }

  order = await ownedUpdate(
    order,
    { $set: { status: OrderStatusEnum.RESERVED } },
    { status: OrderStatusEnum.PENDING, cancellationRequested: false },
  );
  if (!order?.leaseToken) return finish(order);

  const fresh = await Order.findOne(ownership(order));
  if (!fresh) return finish(await Order.findById(order._id));
  if (fresh.cancellationRequested) return finish(await finishCancellation(fresh, trace));

  try {
    const confirmation = await stockClient.confirm(
      fresh.reservationId,
      String(fresh._id),
      fresh.lockedUntil.getTime(),
      trace,
    );
    if (confirmation.code === "COMMITTED") {
      return finish(await updateTerminal(fresh, OrderStatusEnum.CONFIRMED, { confirmedAt: new Date() }));
    }
    return finish(await scheduleRetry(fresh, new Error("Unknown confirmation result")));
  } catch (error) {
    if (error instanceof StockServiceError && [
      "RESERVATION_TERMINAL",
      "RESERVATION_EXPIRED",
    ].includes(error.code)) {
      const current = await Order.findById(fresh._id);
      const cancelled = current?.cancellationRequested;
      return finish(await updateTerminal(
        fresh,
        cancelled ? OrderStatusEnum.CANCELLED : OrderStatusEnum.REJECTED,
        {
          terminalReason: error.data?.state || error.code,
          ...(cancelled ? { cancelledAt: new Date() } : {}),
        },
      ));
    }
    return finish(await scheduleRetry(fresh, error));
  }
}

function leaseUpdate(now) {
  return {
    $set: {
      lockedUntil: new Date(now.getTime() + leaseMs),
      leaseToken: randomUUID(),
    },
    $inc: { attempts: 1 },
  };
}

export async function processOrder(orderId, trace = {}) {
  const now = new Date();
  const leased = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: RECOVERABLE }, lockedUntil: { $lte: now } },
    leaseUpdate(now),
    { returnDocument: "after" },
  );
  if (!leased) return Order.findById(orderId);
  return execute(leased, trace);
}

export async function processNextDueOrder() {
  const now = new Date();
  const leased = await Order.findOneAndUpdate(
    {
      status: { $in: RECOVERABLE },
      nextAttemptAt: { $lte: now },
      lockedUntil: { $lte: now },
    },
    leaseUpdate(now),
    { returnDocument: "after", sort: { nextAttemptAt: 1 } },
  );
  if (!leased) return null;
  return execute(leased);
}
