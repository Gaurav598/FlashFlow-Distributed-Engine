import mongoose, { Schema } from "mongoose";
import {
  AvailableOrderStatus,
  AvailablePaymentStatus,
  OrderStatusEnum,
  PaymentStatusEnum,
} from "../utils/constants.js";

const orderSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    productId: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    idempotencyKey: { type: String, required: true },
    reservationId: { type: String, required: true },
    status: {
      type: String,
      enum: AvailableOrderStatus,
      default: OrderStatusEnum.PENDING,
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: AvailablePaymentStatus,
      default: PaymentStatusEnum.PENDING,
      index: true,
    },
    paymentReference: { type: String, default: null },
    paidAt: { type: Date, default: null },
    simulatePaymentFailure: { type: Boolean, default: false },
    traceId: { type: String, default: null },
    cancellationRequested: { type: Boolean, default: false },
    terminalReason: { type: String, default: null },
    lastError: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    lockedUntil: { type: Date, default: new Date(0), index: true },
    leaseToken: { type: String, default: null },
    confirmedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
  },
  { timestamps: true, optimisticConcurrency: true },
);

orderSchema.index(
  { reservationId: 1 },
  { unique: true, partialFilterExpression: { reservationId: { $type: "string" } } },
);
orderSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
);
orderSchema.index({ status: 1, nextAttemptAt: 1, lockedUntil: 1 });
orderSchema.index({ status: 1, paymentStatus: 1, confirmedAt: 1 });

export const Order = mongoose.model("Order", orderSchema);
