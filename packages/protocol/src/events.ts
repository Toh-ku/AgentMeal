import { z } from "zod";
import { AgentSseEventSchema } from "./api.js";
import { IsoDateStringSchema, ReceiptSourceTypeSchema } from "./entities.js";

export const OutboxEventSchema = z.object({
  id: z.string().min(1),
  aggregateType: z.string().min(1),
  aggregateId: z.string().min(1),
  eventType: z.string().min(1),
  userId: z.string().min(1).nullable(),
  payload: z.record(z.unknown()),
  createdAt: IsoDateStringSchema,
  publishedAt: IsoDateStringSchema.nullable(),
  retryCount: z.number().int().min(0),
  nextRetryAt: IsoDateStringSchema.nullable(),
  lastError: z.string().nullable(),
});
export type OutboxEvent = z.infer<typeof OutboxEventSchema>;

export const ConversationCommandEventSchema = z.object({
  commandId: z.string().min(1),
  runId: z.string().min(1),
  traceId: z.string().min(1),
  requestId: z.string().min(1),
  userId: z.string().min(1),
  conversationId: z.string().min(1),
  content: z.string().min(1),
  creditReservationId: z.string().min(1),
  createdAt: IsoDateStringSchema,
});
export type ConversationCommandEvent = z.infer<
  typeof ConversationCommandEventSchema
>;

export const SequencedConversationEventSchema = z.object({
  runId: z.string().min(1),
  traceId: z.string().min(1),
  userId: z.string().min(1),
  conversationId: z.string().min(1),
  seq: z.number().int().min(1),
  event: AgentSseEventSchema,
  timestamp: IsoDateStringSchema,
});
export type SequencedConversationEvent = z.infer<
  typeof SequencedConversationEventSchema
>;

export const ReceiptJobPayloadSchema = z.object({
  jobId: z.string().min(1),
  traceId: z.string().min(1),
  requestId: z.string().min(1),
  userId: z.string().min(1),
  sourceType: ReceiptSourceTypeSchema,
  objectKeys: z.array(z.string().min(1)).min(1),
  creditReservationId: z.string().min(1),
  createdAt: IsoDateStringSchema,
});
export type ReceiptJobPayload = z.infer<typeof ReceiptJobPayloadSchema>;

export const ConversationCancelSignalSchema = z.object({
  runId: z.string().min(1),
  userId: z.string().min(1),
  conversationId: z.string().min(1),
  requestedAt: IsoDateStringSchema,
});
export type ConversationCancelSignal = z.infer<
  typeof ConversationCancelSignalSchema
>;
