import { z } from "zod";

export const ErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "CONFLICT",
  "CONVERSATION_BUSY",
  "IDEMPOTENCY_CONFLICT",
  "PAYLOAD_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "INSUFFICIENT_CREDITS",
  "RATE_LIMITED",
  "QUOTA_EXCEEDED",
  "MODEL_TIMEOUT",
  "VLM_EXTRACTION_FAILED",
  "VLM_TIMEOUT",
  "ALLERGEN_BLOCKED",
  "PATH_TRAVERSAL_BLOCKED",
  "SSRF_BLOCKED",
  "WEBHOOK_DELIVERY_FAILED",
  "EMAIL_VERIFICATION_INVALID",
  "EMAIL_DELIVERY_FAILED",
  "SERVICE_UNAVAILABLE",
  "INTERNAL_ERROR",
]);

export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
    details: z.record(z.unknown()).optional(),
  }),
});

export type ApiError = z.infer<typeof ApiErrorSchema>;
