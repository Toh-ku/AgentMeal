import { z } from "zod";
import {
  IntakeDraftItemSchema,
  IntakeDraftSchema,
  InventoryItemSchema,
  InventoryStatusSchema,
  InviteCodeSchema,
  MealLogUsedItemSchema,
  MealSlotSchema,
  PantryStapleSchema,
  PendingActionSchema,
  ReceiptSourceTypeSchema,
  ReminderChannelSchema,
  ReminderDeliveryStatusSchema,
  ShoppingListItemSchema,
  ShoppingListSourceSchema,
  ShoppingListStatusSchema,
  StorageLocationSchema,
  UserAccountSchema,
  UserStatusSchema,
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

export const MAX_RECEIPT_IMAGES_PER_DRAFT = 4;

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
  reconciledShoppingItems: z.array(ShoppingListItemSchema).optional(),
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
  completeOnboarding: z.boolean().optional(),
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

export const QuotaSourceSchema = z.enum(["shared_quota", "unconfigured"]);
export type QuotaSource = z.infer<typeof QuotaSourceSchema>;

export const QuotaStatusViewSchema = z.object({
  source: QuotaSourceSchema,
  dailyChatLimit: z.number().int().min(0),
  dailyChatUsed: z.number().int().min(0),
  dailyVisionLimit: z.number().int().min(0),
  dailyVisionUsed: z.number().int().min(0),
  resetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  timezone: z.string().min(1),
});
export type QuotaStatusView = z.infer<typeof QuotaStatusViewSchema>;

export const UserModelStatusViewSchema = z.object({
  configured: z.boolean(),
  quota: QuotaStatusViewSchema,
});
export type UserModelStatusView = z.infer<typeof UserModelStatusViewSchema>;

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
  authenticated: z.boolean(),
  bootstrapRequired: z.boolean(),
  user: UserAccountSchema.nullable(),
});
export type AuthStatusView = z.infer<typeof AuthStatusViewSchema>;

const UsernameInputSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_]{3,32}$/, "用户名需为 3–32 位字母、数字或下划线");

const PasswordInputSchema = z
  .string()
  .min(8, "密码长度至少 8 位")
  .max(128, "密码长度不能超过 128 位");

export const AuthBootstrapAdminInputSchema = z.object({
  username: UsernameInputSchema,
  password: PasswordInputSchema,
});
export type AuthBootstrapAdminInput = z.infer<
  typeof AuthBootstrapAdminInputSchema
>;

export const AuthRegisterInputSchema = z.object({
  username: UsernameInputSchema,
  password: PasswordInputSchema,
  inviteCode: z.string().trim().min(6).max(64),
});
export type AuthRegisterInput = z.infer<typeof AuthRegisterInputSchema>;

export const AuthLoginInputSchema = z.object({
  username: UsernameInputSchema,
  password: z.string().min(1).max(128),
});
export type AuthLoginInput = z.infer<typeof AuthLoginInputSchema>;

export const CreateInviteInputSchema = z.object({
  maxUses: z.number().int().min(1).max(1_000).default(1),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
  note: z.string().trim().max(120).nullable().optional(),
});
export type CreateInviteInput = z.infer<typeof CreateInviteInputSchema>;

export const AdminUpdateUserInputSchema = z.object({
  status: UserStatusSchema.optional(),
  dailyChatQuota: z.number().int().min(0).max(10_000).optional(),
  dailyVisionQuota: z.number().int().min(0).max(1_000).optional(),
});
export type AdminUpdateUserInput = z.infer<typeof AdminUpdateUserInputSchema>;

export const AdminUserSummarySchema = UserAccountSchema.extend({
  storageBytes: z.number().int().min(0),
  todayChatUsed: z.number().int().min(0),
  todayVisionUsed: z.number().int().min(0),
});
export type AdminUserSummary = z.infer<typeof AdminUserSummarySchema>;

export const AdminOverviewSchema = z.object({
  totalUsers: z.number().int().min(0),
  activeUsers: z.number().int().min(0),
  activeInvites: z.number().int().min(0),
  totalStorageBytes: z.number().int().min(0),
  todaySharedChatUsed: z.number().int().min(0),
  todaySharedVisionUsed: z.number().int().min(0),
  sharedProviderConfigured: z.boolean(),
});
export type AdminOverview = z.infer<typeof AdminOverviewSchema>;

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

export const ListConversationsQuerySchema = z.object({
  includeArchived: z.boolean().optional(),
  archivedOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type ListConversationsQuery = z.infer<
  typeof ListConversationsQuerySchema
>;

export const UpdateConversationInputSchema = z
  .object({
    title: z.string().trim().min(1).max(160).optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (data) => data.title !== undefined || data.archived !== undefined,
    { message: "至少需要提供一个要更新的字段（title 或 archived）。" },
  );
export type UpdateConversationInput = z.infer<
  typeof UpdateConversationInputSchema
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

export const ActiveRunToolTraceSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(["running", "done", "error"]),
});
export type ActiveRunToolTrace = z.infer<typeof ActiveRunToolTraceSchema>;

export const ActiveConversationRunViewSchema = z.object({
  runId: z.string().min(1),
  conversationId: z.string().min(1),
  status: z.enum(["running", "done", "cancelled", "error"]),
  seq: z.number().int().min(0),
  text: z.string(),
  toolTraces: z.array(ActiveRunToolTraceSchema),
  pendingActions: z.array(PendingActionSchema),
  workingContext: WorkingContextSchema.nullable(),
  startedAt: z.string().min(1),
});
export type ActiveConversationRunView = z.infer<
  typeof ActiveConversationRunViewSchema
>;

export const CancelConversationRunOutputSchema = z.object({
  cancelled: z.boolean(),
  conversationId: z.string().min(1),
});
export type CancelConversationRunOutput = z.infer<
  typeof CancelConversationRunOutputSchema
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
    conversationTitle: z.string().min(1).max(160).optional(),
  }),
  z.object({
    type: z.literal("cancelled"),
    conversationId: z.string().min(1),
    assistantMessageId: z.string().min(1).nullable(),
    content: z.string(),
    pendingActions: z.array(PendingActionSchema),
    workingContext: WorkingContextSchema,
    conversationTitle: z.string().min(1).max(160).optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
]);
export type AgentSseEvent = z.infer<typeof AgentSseEventSchema>;

export const CreateShoppingListItemInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(60).default("other"),
  quantity: z.number().finite().positive().nullable().optional(),
  unit: z.string().trim().min(1).max(32).nullable().optional(),
  source: ShoppingListSourceSchema.default("manual"),
  notes: z.string().max(500).nullable().optional(),
});
export type CreateShoppingListItemInput = z.infer<
  typeof CreateShoppingListItemInputSchema
>;

export const UpdateShoppingListItemInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  category: z.string().trim().min(1).max(60).optional(),
  quantity: z.number().finite().positive().nullable().optional(),
  unit: z.string().trim().min(1).max(32).nullable().optional(),
  status: ShoppingListStatusSchema.optional(),
  notes: z.string().max(500).nullable().optional(),
});
export type UpdateShoppingListItemInput = z.infer<
  typeof UpdateShoppingListItemInputSchema
>;

export const ListShoppingListQuerySchema = z.object({
  status: ShoppingListStatusSchema.optional(),
  query: z.string().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListShoppingListQuery = z.infer<typeof ListShoppingListQuerySchema>;

export const ClearPurchasedShoppingListOutputSchema = z.object({
  deletedCount: z.number().int().min(0),
});
export type ClearPurchasedShoppingListOutput = z.infer<
  typeof ClearPurchasedShoppingListOutputSchema
>;

export const ReminderSettingsViewSchema = z.object({
  enabled: z.boolean(),
  channel: ReminderChannelSchema,
  withinDays: z.number().int().min(1).max(14),
  remindHour: z.number().int().min(0).max(23),
  timezone: z.string().min(1).max(64),
  webhookUrlConfigured: z.boolean(),
  webhookUrlMasked: z.string().nullable(),
  authSecretConfigured: z.boolean(),
  signingSecretConfigured: z.boolean(),
  lastSentLocalDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  lastAttemptAt: z.string().min(1).nullable(),
  lastStatus: ReminderDeliveryStatusSchema,
  lastError: z.string().max(500).nullable(),
  updatedAt: z.string().min(1).nullable(),
});
export type ReminderSettingsView = z.infer<typeof ReminderSettingsViewSchema>;

export const UpdateReminderSettingsInputSchema = z.object({
  enabled: z.boolean().optional(),
  channel: ReminderChannelSchema.optional(),
  withinDays: z.number().int().min(1).max(14).optional(),
  remindHour: z.number().int().min(0).max(23).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  webhookUrl: z.string().trim().min(1).max(2048).optional(),
  clearWebhookUrl: z.boolean().optional(),
  authSecret: z.string().trim().min(1).max(512).optional(),
  clearAuthSecret: z.boolean().optional(),
  signingSecret: z.string().trim().min(1).max(512).optional(),
  clearSigningSecret: z.boolean().optional(),
});
export type UpdateReminderSettingsInput = z.infer<
  typeof UpdateReminderSettingsInputSchema
>;

export const TestReminderOutputSchema = z.object({
  delivered: z.boolean(),
  channel: ReminderChannelSchema,
  expiringCount: z.number().int().min(0),
  message: z.string().min(1),
  settings: ReminderSettingsViewSchema,
});
export type TestReminderOutput = z.infer<typeof TestReminderOutputSchema>;
