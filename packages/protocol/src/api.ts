import { z } from "zod";
import {
  IntakeDraftItemSchema,
  IntakeDraftSchema,
  InventoryItemSchema,
  InventoryStatusSchema,
  MealLogUsedItemSchema,
  MealSlotSchema,
  PantryStapleSchema,
  PendingActionSchema,
  ReceiptSourceTypeSchema,
  StorageLocationSchema,
  WorkingContextSchema,
} from "./entities.js";
import { WorkingContextPatchInputSchema } from "./tools.js";

export const CreateInventoryItemInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(60).default("other"),
  quantity: z.number().finite().min(0),
  unit: z.string().trim().min(1).max(32),
  location: StorageLocationSchema.default("fridge"),
  purchasedAt: z.string().min(1).optional(),
  expiresAt: z.string().min(1).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});
export type CreateInventoryItemInput = z.infer<
  typeof CreateInventoryItemInputSchema
>;

export const UpdateInventoryItemInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  category: z.string().trim().min(1).max(60).optional(),
  quantity: z.number().finite().min(0).optional(),
  unit: z.string().trim().min(1).max(32).optional(),
  location: StorageLocationSchema.optional(),
  expiresAt: z.string().min(1).nullable().optional(),
  status: InventoryStatusSchema.optional(),
  notes: z.string().max(500).nullable().optional(),
});
export type UpdateInventoryItemInput = z.infer<
  typeof UpdateInventoryItemInputSchema
>;

export const ListInventoryQuerySchema = z.object({
  query: z.string().max(120).optional(),
  category: z.string().max(60).optional(),
  location: StorageLocationSchema.optional(),
  status: InventoryStatusSchema.optional(),
  expiringWithinDays: z.coerce.number().int().min(0).max(90).optional(),
});
export type ListInventoryQuery = z.infer<typeof ListInventoryQuerySchema>;

export const VlmExtractedItemSchema = z.object({
  rawText: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(60).default("other"),
  quantity: z.coerce.number().finite().positive().default(1),
  unit: z.string().trim().min(1).max(32).default("份"),
  location: StorageLocationSchema.catch("fridge").default("fridge"),
  estimatedShelfLifeDays: z
    .preprocess(
      (val) => {
        if (val === null || val === undefined || val === "") return null;
        const n = Number(val);
        return Number.isFinite(n) && n >= 1 ? Math.round(n) : null;
      },
      z.number().int().min(1).max(1095).nullable(),
    )
    .optional(),
  confidence: z.coerce.number().min(0).max(1).catch(0.8).default(0.8),
  isFood: z.boolean().default(true),
});
export type VlmExtractedItem = z.infer<typeof VlmExtractedItemSchema>;

export const VlmReceiptExtractionSchema = z.object({
  purchasedAt: z.preprocess(
    (val) => (typeof val === "string" && val.trim().length === 0 ? null : val),
    z.string().min(1).nullable().optional(),
  ),
  items: z.array(VlmExtractedItemSchema),
});
export type VlmReceiptExtraction = z.infer<typeof VlmReceiptExtractionSchema>;

export const CreateIntakeDraftFromImageMetaSchema = z.object({
  sourceType: ReceiptSourceTypeSchema.default("receipt_photo"),
});
export type CreateIntakeDraftFromImageMeta = z.infer<
  typeof CreateIntakeDraftFromImageMetaSchema
>;

export const ConfirmIntakeDraftItemInputSchema = IntakeDraftItemSchema.pick({
  id: true,
  name: true,
  category: true,
  quantity: true,
  unit: true,
  location: true,
  expiresAt: true,
  selected: true,
});
export type ConfirmIntakeDraftItemInput = z.infer<
  typeof ConfirmIntakeDraftItemInputSchema
>;

export const ConfirmIntakeDraftInputSchema = z.object({
  purchasedAt: z.string().min(1).optional(),
  items: z.array(ConfirmIntakeDraftItemInputSchema),
});
export type ConfirmIntakeDraftInput = z.infer<
  typeof ConfirmIntakeDraftInputSchema
>;

export const ConfirmIntakeDraftOutputSchema = z.object({
  draft: IntakeDraftSchema,
  createdItems: z.array(InventoryItemSchema),
  alreadyConfirmed: z.boolean(),
});
export type ConfirmIntakeDraftOutput = z.infer<
  typeof ConfirmIntakeDraftOutputSchema
>;

export const ReceiptStorageStatsSchema = z.object({
  unpurgedCount: z.number().int().min(0),
  unpurgedBytes: z.number().int().min(0),
  purgedCount: z.number().int().min(0),
  purgeableCount: z.number().int().min(0),
  purgeableBytes: z.number().int().min(0),
});
export type ReceiptStorageStats = z.infer<typeof ReceiptStorageStatsSchema>;

export const PurgeReceiptsInputSchema = z.object({
  olderThanDays: z.number().int().min(0).max(3650).optional(),
  includeFailed: z.boolean().default(true),
});
export type PurgeReceiptsInput = z.infer<typeof PurgeReceiptsInputSchema>;

export const PurgeReceiptsOutputSchema = z.object({
  purgedCount: z.number().int().min(0),
  freedBytes: z.number().int().min(0),
  remainingCount: z.number().int().min(0),
});
export type PurgeReceiptsOutput = z.infer<typeof PurgeReceiptsOutputSchema>;

export const UpdateUserProfileInputSchema = z.object({
  allergens: z.array(z.string().trim().min(1).max(60)).optional(),
  dislikes: z.array(z.string().trim().min(1).max(60)).optional(),
  tastes: z.array(z.string().trim().min(1).max(60)).optional(),
  defaultServings: z.number().int().min(1).max(20).optional(),
  appliances: z.array(z.string().trim().min(1).max(60)).optional(),
  pantryStaples: z.array(PantryStapleSchema).optional(),
  defaultMaxPrepMinutes: z.number().int().min(5).max(240).nullable().optional(),
});
export type UpdateUserProfileInput = z.infer<
  typeof UpdateUserProfileInputSchema
>;

export const ProviderKindSchema = z.enum([
  "deepseek",
  "openai_compatible",
  "gemini",
  "anthropic",
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const UpdateProviderSettingsInputSchema = z.object({
  provider: ProviderKindSchema.default("deepseek"),
  baseUrl: z.string().url().optional(),
  chatModel: z.string().trim().min(1).max(120),
  visionModel: z.string().trim().min(1).max(120),
  apiKey: z.string().trim().min(1).max(500).optional(),
  visionProvider: ProviderKindSchema.nullable().optional(),
  visionBaseUrl: z.string().url().nullable().optional(),
  visionApiKey: z.string().trim().min(1).max(500).nullable().optional(),
});
export type UpdateProviderSettingsInput = z.infer<
  typeof UpdateProviderSettingsInputSchema
>;

export const ProviderSettingsViewSchema = z.object({
  provider: ProviderKindSchema,
  baseUrl: z.string().url().nullable(),
  chatModel: z.string().min(1),
  visionModel: z.string().min(1),
  apiKeyConfigured: z.boolean(),
  apiKeyMasked: z.string().nullable(),
  visionProvider: ProviderKindSchema.nullable(),
  visionBaseUrl: z.string().url().nullable(),
  visionApiKeyConfigured: z.boolean(),
  visionApiKeyMasked: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type ProviderSettingsView = z.infer<typeof ProviderSettingsViewSchema>;

export const AuthStatusViewSchema = z.object({
  lanMode: z.boolean(),
  authRequired: z.boolean(),
  authenticated: z.boolean(),
});
export type AuthStatusView = z.infer<typeof AuthStatusViewSchema>;

export const AuthLoginInputSchema = z.object({
  passphrase: z.string().trim().min(1).max(200),
});
export type AuthLoginInput = z.infer<typeof AuthLoginInputSchema>;

export const CreateMealLogInputSchema = z.object({
  mealDate: z.string().min(1).optional(),
  mealSlot: MealSlotSchema.default("unspecified"),
  title: z.string().trim().min(1).max(160),
  usedItems: z.array(MealLogUsedItemSchema).default([]),
  notes: z.string().max(500).nullable().optional(),
});
export type CreateMealLogInput = z.infer<typeof CreateMealLogInputSchema>;

export const CreateConversationInputSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
});
export type CreateConversationInput = z.infer<
  typeof CreateConversationInputSchema
>;

export const SendMessageInputSchema = z.object({
  content: z.string().trim().min(1).max(4000),
});
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

export const PatchWorkingContextInputSchema =
  WorkingContextPatchInputSchema.extend({
    clearAll: z.boolean().optional(),
  });
export type PatchWorkingContextInput = z.infer<
  typeof PatchWorkingContextInputSchema
>;

export const DecidePendingActionInputSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  overridePayload: z.record(z.unknown()).optional(),
});
export type DecidePendingActionInput = z.infer<
  typeof DecidePendingActionInputSchema
>;

export const DecidePendingActionOutputSchema = z.object({
  pendingAction: PendingActionSchema,
  alreadyDecided: z.boolean(),
  appliedResult: z.record(z.unknown()).nullable(),
});
export type DecidePendingActionOutput = z.infer<
  typeof DecidePendingActionOutputSchema
>;

export const ContextCompactionResultSchema = z.object({
  confirmedDecisions: z.array(z.string().trim().min(1)).default([]),
  rejectedOptions: z.array(z.string().trim().min(1)).default([]),
  mentionedFacts: z.array(z.string().trim().min(1)).default([]),
  openQuestions: z.array(z.string().trim().min(1)).default([]),
});
export type ContextCompactionResult = z.infer<
  typeof ContextCompactionResultSchema
>;

export const AgentSseEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text_delta"),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("tool_start"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
  }),
  z.object({
    type: z.literal("tool_end"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    isError: z.boolean(),
  }),
  z.object({
    type: z.literal("working_context_updated"),
    workingContext: WorkingContextSchema,
  }),
  z.object({
    type: z.literal("pending_action_created"),
    pendingAction: PendingActionSchema,
  }),
  z.object({
    type: z.literal("done"),
    conversationId: z.string().min(1),
    assistantMessageId: z.string().min(1),
    content: z.string(),
    pendingActions: z.array(PendingActionSchema),
    workingContext: WorkingContextSchema,
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
]);
export type AgentSseEvent = z.infer<typeof AgentSseEventSchema>;
