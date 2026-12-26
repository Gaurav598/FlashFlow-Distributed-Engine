import crypto from "node:crypto";
import redis from "../db/redis.js";
import { Order } from "../models/order.model.js";
import { OutboxEvent } from "../models/outbox.model.js";
import { OrderStatusEnum, PaymentStatusEnum } from "../utils/constants.js";
import { outboxEventsTotal, paymentOutcomesTotal } from "../utils/metrics.js";

export const ORDER_EVENTS_STREAM = process.env.ORDER_EVENTS_STREAM || "ff:events:orders";
const PAYMENT_GROUP = "payment-processors";
const CONSUMER_NAME = `order-worker-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
const MAX_OUTBOX_ATTEMPTS = 10;
const STREAM_MAXLEN = Number(process.env.ORDER_STREAM_MAXLEN || 10_000);

let groupInitialized = false;

function parseFields(flat) {
  const obj = {};
  for (let i = 0; i < flat.length; i += 2) {
    obj[flat[i]] = flat[i + 1];
  }
  return obj;
}

export async function enqueueOutboxEvent({ eventId, aggregateId, type, payload, traceId = null }) {
  try {
    await OutboxEvent.updateOne(
      { eventId },
      {
        $setOnInsert: {
          eventId,
          aggregateId: String(aggregateId),
          type,
          payload,
          traceId,
          status: "pending",
          nextAttemptAt: new Date(),
        },
      },
      { upsert: true },
    );
    outboxEventsTotal.inc({ type, status: "enqueued" });
  } catch (error) {
    if (error?.code !== 11000) {
      console.error("Failed to enqueue outbox event:", error.message);
    }
  }
}

export async function relayPendingOutboxBatch(limit = 50) {
  if (!redis || redis.status !== "ready") return 0;
  const now = new Date();
  const pending = await OutboxEvent.find({
    status: "pending",
    nextAttemptAt: { $lte: now },
  }).sort({ nextAttemptAt: 1 }).limit(limit);

  let published = 0;
  for (const event of pending) {
    try {
      const streamId = await redis.xadd(
        ORDER_EVENTS_STREAM,
        "MAXLEN", "~", String(STREAM_MAXLEN),
        "*",
        "eventId", event.eventId,
        "type", event.type,
        "aggregateId", event.aggregateId,
        "traceId", event.traceId || "",
        "emittedAt", new Date().toISOString(),
        "payload", JSON.stringify(event.payload),
      );
      await OutboxEvent.updateOne(
        { _id: event._id, status: "pending" },
        {
          $set: {
            status: "published",
            publishedAt: new Date(),
            streamId,
            lastError: null,
          },
          $inc: { attempts: 1 },
        },
      );
      outboxEventsTotal.inc({ type: event.type, status: "published" });
      published += 1;
    } catch (error) {
      const nextAttempts = event.attempts + 1;
      const dead = nextAttempts >= MAX_OUTBOX_ATTEMPTS;
      await OutboxEvent.updateOne(
        { _id: event._id, status: "pending" },
        {
          $set: {
            status: dead ? "dead_letter" : "pending",
            lastError: error.message,
            nextAttemptAt: new Date(Date.now() + Math.min(30_000, 250 * (2 ** Math.min(nextAttempts, 7)))),
          },
          $inc: { attempts: 1 },
        },
      );
      outboxEventsTotal.inc({ type: event.type, status: dead ? "dead_letter" : "retry" });
    }
  }
  return published;
}

export async function ensurePaymentConsumerGroup() {
  if (!redis || redis.status !== "ready" || groupInitialized) return groupInitialized;
  try {
    await redis.xgroup("CREATE", ORDER_EVENTS_STREAM, PAYMENT_GROUP, "0", "MKSTREAM");
    groupInitialized = true;
  } catch (error) {
    if (String(error?.message || "").includes("BUSYGROUP")) {
      groupInitialized = true;
    } else {
      throw error;
    }
  }
  return groupInitialized;
}

async function handleStreamEntry(entryId, fields) {
  const data = parseFields(fields);
  if (data.type !== "order.confirmed") {
    await redis.xack(ORDER_EVENTS_STREAM, PAYMENT_GROUP, entryId);
    return;
  }

  let payload = {};
  try {
    payload = JSON.parse(data.payload || "{}");
  } catch {
    payload = {};
  }

  const orderId = data.aggregateId;
  const shouldFail = Boolean(payload.simulatePaymentFailure);
  const nextStatus = shouldFail ? PaymentStatusEnum.FAILED : PaymentStatusEnum.CAPTURED;
  const paymentRef = shouldFail ? null : `pay_${crypto.randomBytes(6).toString("hex")}`;

  const updated = await Order.findOneAndUpdate(
    {
      _id: orderId,
      status: OrderStatusEnum.CONFIRMED,
      paymentStatus: PaymentStatusEnum.PENDING,
    },
    {
      $set: {
        paymentStatus: nextStatus,
        paymentReference: paymentRef,
        ...(shouldFail ? {} : { paidAt: new Date() }),
      },
    },
    { returnDocument: "after" },
  );

  if (updated) {
    paymentOutcomesTotal.inc({ status: nextStatus });
    await redis.xadd(
      ORDER_EVENTS_STREAM,
      "MAXLEN", "~", String(STREAM_MAXLEN),
      "*",
      "eventId", `${orderId}:payment.${nextStatus}`,
      "type", `payment.${nextStatus}`,
      "aggregateId", orderId,
      "traceId", data.traceId || "",
      "emittedAt", new Date().toISOString(),
      "payload", JSON.stringify({
        orderId,
        productId: updated.productId,
        quantity: updated.quantity,
        paymentStatus: nextStatus,
        paymentReference: paymentRef,
      }),
    );
  }

  await redis.xack(ORDER_EVENTS_STREAM, PAYMENT_GROUP, entryId);
}

export async function processPaymentStreamBatch(limit = 25) {
  if (!redis || redis.status !== "ready") return 0;
  await ensurePaymentConsumerGroup();

  let processed = 0;
  let response;
  try {
    response = await redis.xreadgroup(
      "GROUP", PAYMENT_GROUP, CONSUMER_NAME,
      "COUNT", String(limit),
      "STREAMS", ORDER_EVENTS_STREAM, ">",
    );
  } catch (error) {
    if (String(error?.message || "").includes("NOGROUP")) {
      groupInitialized = false;
      await ensurePaymentConsumerGroup();
      return 0;
    }
    throw error;
  }

  if (Array.isArray(response)) {
    for (const [, entries] of response) {
      for (const [entryId, fields] of entries) {
        await handleStreamEntry(entryId, fields);
        processed += 1;
      }
    }
  }

  // Reclaim stale pending entries left behind by crashed workers (>30s idle).
  const reclaimed = await redis.xautoclaim(
    ORDER_EVENTS_STREAM,
    PAYMENT_GROUP,
    CONSUMER_NAME,
    "30000",
    "0-0",
    "COUNT", "10",
  ).catch(() => null);

  if (Array.isArray(reclaimed) && Array.isArray(reclaimed[1])) {
    for (const [entryId, fields] of reclaimed[1]) {
      if (Array.isArray(fields)) {
        await handleStreamEntry(entryId, fields);
        processed += 1;
      }
    }
  }

  return processed;
}

export async function getStreamSnapshot(limit = 25) {
  const outboxAgg = await OutboxEvent.aggregate([
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]);
  const outboxCounts = { pending: 0, published: 0, dead_letter: 0 };
  for (const row of outboxAgg) outboxCounts[row._id] = row.count;

  const paymentAgg = await Order.aggregate([
    { $match: { status: OrderStatusEnum.CONFIRMED } },
    { $group: { _id: "$paymentStatus", count: { $sum: 1 } } },
  ]);
  const paymentCounts = { pending: 0, captured: 0, failed: 0 };
  for (const row of paymentAgg) {
    if (row._id in paymentCounts) paymentCounts[row._id] = row.count;
  }

  let streamLength = 0;
  let recentEvents = [];
  if (redis && redis.status === "ready") {
    streamLength = await redis.xlen(ORDER_EVENTS_STREAM).catch(() => 0);
    const raw = await redis.xrevrange(ORDER_EVENTS_STREAM, "+", "-", "COUNT", String(limit)).catch(() => []);
    recentEvents = raw.map(([id, fields]) => {
      const parsed = parseFields(fields);
      let payload = {};
      try { payload = JSON.parse(parsed.payload || "{}"); } catch {}
      return {
        streamId: id,
        eventId: parsed.eventId,
        type: parsed.type,
        aggregateId: parsed.aggregateId,
        traceId: parsed.traceId || null,
        emittedAt: parsed.emittedAt || null,
        payload,
      };
    });
  }

  return {
    streamKey: ORDER_EVENTS_STREAM,
    streamLength,
    outboxCounts,
    paymentCounts,
    recentEvents,
  };
}
