import mongoose, { Schema } from "mongoose";

const outboxEventSchema = new Schema(
  {
    eventId: { type: String, required: true, unique: true },
    aggregateId: { type: String, required: true, index: true },
    type: { type: String, required: true, index: true },
    payload: { type: Schema.Types.Mixed, required: true },
    traceId: { type: String, default: null },
    status: {
      type: String,
      enum: ["pending", "published", "dead_letter"],
      default: "pending",
      index: true,
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    publishedAt: { type: Date, default: null },
    streamId: { type: String, default: null },
    lastError: { type: String, default: null },
  },
  { timestamps: true },
);

outboxEventSchema.index({ status: 1, nextAttemptAt: 1 });

export const OutboxEvent = mongoose.model("OutboxEvent", outboxEventSchema);
