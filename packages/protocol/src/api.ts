import { z } from "zod";
import {
  CreditAccountSchema,
  CreditLedgerEntrySchema,
  IntakeDraftItemSchema,
  IntakeDraftSchema,
  InventoryItemSchema,
  InventoryStatusSchema,
  IsoDateStringSchema,
  MealLogUsedItemSchema,
  MealSlotSchema,
  PantryStapleSchema,
  PendingActionSchema,
  ReceiptJobSchema,
  ReceiptJobStatusSchema,
  ReceiptPipelineStageSchema,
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
export const MAX_RECEIPT_IMAGE_BYTES = 10 * 1024 * 1024;

export const ReceiptUploadFileSpecSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  sizeBytes: z.number().int().positive().max(MAX_RECEIPT_IMAGE_BYTES),
});
export type ReceiptUploadFileSpec = z.infer<typeof ReceiptUploadFileSpecSchema>;

export const ReceiptUploadPresignRequestSchema = z.object({
  files: z
    .array(ReceiptUploadFileSpecSchema)
    .min(1)
    .max(MAX_RECEIPT_IMAGES_PER_DRAFT),
  sourceType: ReceiptSourceTypeSchema.default("receipt_photo"),
});
export type ReceiptUploadPresignRequest = z.infer<
  typeof ReceiptUploadPresignRequestSchema
>;

export const ReceiptUploadPresignTargetSchema = z.object({
  objectKey: z.string().min(1),
  uploadUrl: z.string().min(1),
  method: z.literal("PUT"),
  headers: z.record(z.string()),
  expiresAt: IsoDateStringSchema,
});
export type ReceiptUploadPresignTarget = z.infer<
  typeof ReceiptUploadPresignTargetSchema
>;

export const ReceiptUploadPresignResponseSchema = z.object({
  targets: z.array(ReceiptUploadPresignTargetSchema),
});
export type ReceiptUploadPresignResponse = z.infer<
  typeof ReceiptUploadPresignResponseSchema
>;

export const CreateReceiptJobInputSchema = z.object({
  objectKeys: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_RECEIPT_IMAGES_PER_DRAFT),
  sourceType: ReceiptSourceTypeSchema.default("receipt_photo"),
});
export type CreateReceiptJobInput = z.infer<typeof CreateReceiptJobInputSchema>;

export const CreateReceiptJobResponseSchema = z.object({
  jobId: z.string().min(1),
  status: ReceiptJobStatusSchema,
  job: ReceiptJobSchema,
});
export type CreateReceiptJobResponse = z.infer<
  typeof CreateReceiptJobResponseSchema
>;

export const ReceiptJobProgressEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("job_status"),
    jobId: z.string().min(1),
    status: ReceiptJobStatusSchema,
    stage: ReceiptPipelineStageSchema.nullable().optional(),
    operator: z.string().min(1).nullable().optional(),
  }),
  z.object({
    type: z.literal("operator_progress"),
    jobId: z.string().min(1),
    stage: ReceiptPipelineStageSchema,
    operator: z.string().min(1),
    status: z.enum(["running", "ok", "skipped", "degraded", "failed"]),
    note: z.string().max(300).optional(),
  }),
  z.object({
    type: z.literal("job_completed"),
    jobId: z.string().min(1),
    draftId: z.string().min(1),
    cacheHit: z.boolean(),
  }),
  z.object({
    type: z.literal("job_failed"),
    jobId: z.string().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
]);
export type ReceiptJobProgressEvent = z.infer<
  typeof ReceiptJobProgressEventSchema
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

export const CreditAccountViewSchema = z.object({
  account: CreditAccountSchema,
  recentLedger: z.array(CreditLedgerEntrySchema),
});
export type CreditAccountView = z.infer<typeof CreditAccountViewSchema>;

export const AdminAdjustCreditsInputSchema = z.object({
  deltaCredits: z
    .number()
    .int()
    .min(-100_000_000)
    .max(100_000_000)
    .refine((n) => n !== 0, { message: "调整额度不能为 0" }),
  reason: z.string().trim().min(1).max(200),
});
export type AdminAdjustCreditsInput = z.infer<
  typeof AdminAdjustCreditsInputSchema
>;

export const AuthStatusViewSchema = z.object({
  authenticated: z.boolean(),
  registrationEnabled: z.boolean(),
  emailVerificationRequired: z.boolean(),
  user: UserAccountSchema.nullable(),
});
export type AuthStatusView = z.infer<typeof AuthStatusViewSchema>;

const UsernameInputSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_]{3,32}$/, "用户名需为 3–32 位字母、数字或下划线");

export const EmailInputSchema = z
  .string()
  .trim()
  .min(3, "请输入有效的邮箱地址")
  .max(254, "邮箱长度不能超过 254 位")
  .email("请输入有效的邮箱地址")
  .transform((value) => value.toLowerCase());

export const EmailVerificationCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, "请输入 6 位数字验证码");

const LoginIdentifierInputSchema = z
  .string()
  .trim()
  .min(3, "请输入有效的用户名或邮箱")
  .max(254, "用户名或邮箱长度不能超过 254 位")
  .refine(
    (value) =>
      /^[a-zA-Z0-9_]{3,32}$/.test(value) ||
      z.string().email().safeParse(value).success,
    "请输入有效的用户名或邮箱",
  );

const PasswordInputSchema = z
  .string()
  .min(8, "密码长度至少 8 位")
  .max(128, "密码长度不能超过 128 位");

export const AuthSendEmailCodeInputSchema = z.object({
  email: EmailInputSchema,
});
export type AuthSendEmailCodeInput = z.infer<
  typeof AuthSendEmailCodeInputSchema
>;

export const AuthSendEmailCodeOutputSchema = z.object({
  sent: z.literal(true),
  expiresInSeconds: z.number().int().positive(),
  cooldownSeconds: z.number().int().positive(),
});
export type AuthSendEmailCodeOutput = z.infer<
  typeof AuthSendEmailCodeOutputSchema
>;

export const AuthRegisterInputSchema = z.object({
  username: UsernameInputSchema,
  password: PasswordInputSchema,
  email: EmailInputSchema.optional(),
  verificationCode: EmailVerificationCodeSchema.optional(),
});
export type AuthRegisterInput = z.infer<typeof AuthRegisterInputSchema>;

export const AuthLoginInputSchema = z.object({
  username: LoginIdentifierInputSchema,
  password: z.string().min(1).max(128),
});
export type AuthLoginInput = z.infer<typeof AuthLoginInputSchema>;

export const AdminUpdateUserInputSchema = z.object({
  status: UserStatusSchema.optional(),
});
export type AdminUpdateUserInput = z.infer<typeof AdminUpdateUserInputSchema>;

export const AdminUserSummarySchema = UserAccountSchema.extend({
  storageBytes: z.number().int().min(0),
  balanceCredits: z.number().int().min(0),
  frozenCredits: z.number().int().min(0),
});
export type AdminUserSummary = z.infer<typeof AdminUserSummarySchema>;

export const AdminOverviewSchema = z.object({
  totalUsers: z.number().int().min(0),
  activeUsers: z.number().int().min(0),
  totalStorageBytes: z.number().int().min(0),
  totalCreditsConsumed: z.number().int().min(0),
  llmGatewayConfigured: z.boolean(),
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
  limit: z.number().int().min(1).max(200).optional(),
});
export type ListConversationsQuery = z.infer<
  typeof ListConversationsQuerySchema
>;

export const UpdateConversationInputSchema = z.object({
  title: z.string().trim().min(1).max(160),
});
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
