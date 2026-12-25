import { z } from "zod";

export const IsoDateStringSchema = z.string().min(1);

export const StorageLocationSchema = z.enum(["fridge", "freezer", "pantry"]);
export type StorageLocation = z.infer<typeof StorageLocationSchema>;

export const InventoryStatusSchema = z.enum([
  "active",
  "low",
  "consumed",
  "discarded",
]);
export type InventoryStatus = z.infer<typeof InventoryStatusSchema>;

export const InventoryItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  category: z.string().min(1).max(60).default("other"),
  quantity: z.number().finite().min(0),
  unit: z.string().min(1).max(32),
  location: StorageLocationSchema,
  purchasedAt: IsoDateStringSchema,
  expiresAt: IsoDateStringSchema.nullable(),
  sourceDraftId: z.string().min(1).nullable(),
  status: InventoryStatusSchema,
  notes: z.string().max(500).nullable(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type InventoryItem = z.infer<typeof InventoryItemSchema>;

export const ReceiptSourceTypeSchema = z.enum([
  "receipt_photo",
  "app_order_screenshot",
]);
export type ReceiptSourceType = z.infer<typeof ReceiptSourceTypeSchema>;

export const ReceiptImageSchema = z.object({
  id: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceType: ReceiptSourceTypeSchema,
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  sizeBytes: z.number().int().positive(),
  objectKey: z.string().min(1),
  createdAt: IsoDateStringSchema,
  purgedAt: IsoDateStringSchema.nullable(),
});
export type ReceiptImage = z.infer<typeof ReceiptImageSchema>;

export const IntakeDraftStatusSchema = z.enum([
  "pending_review",
  "confirmed",
  "cancelled",
  "failed",
]);
export type IntakeDraftStatus = z.infer<typeof IntakeDraftStatusSchema>;

export const ReceiptPipelineStageSchema = z.enum([
  "pre_process",
  "extract",
  "post_process",
]);
export type ReceiptPipelineStage = z.infer<typeof ReceiptPipelineStageSchema>;

export const OperatorTraceStatusSchema = z.enum([
  "ok",
  "skipped",
  "degraded",
  "failed",
]);
export type OperatorTraceStatus = z.infer<typeof OperatorTraceStatusSchema>;

export const OperatorTraceSchema = z.object({
  name: z.string().min(1),
  stage: ReceiptPipelineStageSchema,
  version: z.string().min(1),
  durationMs: z.number().finite().min(0),
  inputCount: z.number().int().min(0),
  outputCount: z.number().int().min(0),
  filteredCount: z.number().int().min(0).default(0),
  mergedCount: z.number().int().min(0).default(0),
  modifiedCount: z.number().int().min(0).default(0),
  status: OperatorTraceStatusSchema,
  note: z.string().max(300).optional(),
});
export type OperatorTrace = z.infer<typeof OperatorTraceSchema>;

export const ReceiptPipelineSummarySchema = z.object({
  pipelineVersion: z.string().min(1),
  totalDurationMs: z.number().finite().min(0),
  cacheHit: z.boolean(),
  reusedFromDraftId: z.string().min(1).nullable(),
  inputImageCount: z.number().int().min(0),
  dedupedImageCount: z.number().int().min(0),
  droppedItemCount: z.number().int().min(0),
  operators: z.array(OperatorTraceSchema),
});
export type ReceiptPipelineSummary = z.infer<
  typeof ReceiptPipelineSummarySchema
>;

export const DraftCorrectionFieldCountsSchema = z.object({
  name: z.number().int().min(0),
  category: z.number().int().min(0),
  quantity: z.number().int().min(0),
  unit: z.number().int().min(0),
  location: z.number().int().min(0),
  expiresAt: z.number().int().min(0),
});
export type DraftCorrectionFieldCounts = z.infer<
  typeof DraftCorrectionFieldCountsSchema
>;

export const DraftCorrectionDiffSchema = z.object({
  totalItems: z.number().int().min(0),
  modifiedItems: z.number().int().min(0),
  editRate: z.number().finite().min(0).max(1),
  unselectedCount: z.number().int().min(0),
  reselectedCount: z.number().int().min(0),
  addedItemCount: z.number().int().min(0),
  fieldEdits: DraftCorrectionFieldCountsSchema,
});
export type DraftCorrectionDiff = z.infer<typeof DraftCorrectionDiffSchema>;

export const IntakeDraftItemSchema = z.object({
  id: z.string().min(1),
  rawText: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
  category: z.string().min(1).max(60).default("other"),
  quantity: z.number().finite().positive(),
  unit: z.string().min(1).max(32),
  location: StorageLocationSchema,
  expiresAt: IsoDateStringSchema.nullable(),
  confidence: z.number().min(0).max(1),
  selected: z.boolean(),
  isFood: z.boolean().default(true),
  canonicalName: z.string().min(1).max(120).nullable().optional(),
  allergenWarnings: z.array(z.string().min(1).max(120)).optional(),
  operatorNotes: z.array(z.string().min(1).max(120)).optional(),
});
export type IntakeDraftItem = z.infer<typeof IntakeDraftItemSchema>;

export const IntakeDraftSchema = z.object({
  id: z.string().min(1),
  receiptImageId: z.string().min(1),
  receiptImageIds: z.array(z.string().min(1)).min(1).optional(),
  status: IntakeDraftStatusSchema,
  duplicateOfDraftId: z.string().min(1).nullable(),
  purchasedAt: IsoDateStringSchema.nullable(),
  errorSummary: z.string().max(500).nullable(),
  items: z.array(IntakeDraftItemSchema),
  cacheHit: z.boolean().optional(),
  pipelineSummary: ReceiptPipelineSummarySchema.nullable().optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
  confirmedAt: IsoDateStringSchema.nullable(),
});
export type IntakeDraft = z.infer<typeof IntakeDraftSchema>;

export const PantryStapleSchema = z.object({
  name: z.string().min(1).max(60),
  available: z.boolean().default(true),
});
export type PantryStaple = z.infer<typeof PantryStapleSchema>;

export const UserProfileSchema = z.object({
  id: z.string().min(1),
  allergens: z.array(z.string().min(1).max(60)),
  dislikes: z.array(z.string().min(1).max(60)),
  tastes: z.array(z.string().min(1).max(60)),
  defaultServings: z.number().int().min(1).max(20),
  appliances: z.array(z.string().min(1).max(60)),
  pantryStaples: z.array(PantryStapleSchema),
  defaultMaxPrepMinutes: z.number().int().min(5).max(240).nullable(),
  onboardingCompletedAt: IsoDateStringSchema.nullable().default(null),
  updatedAt: IsoDateStringSchema,
});
export type UserProfile = z.infer<typeof UserProfileSchema>;

export const MealSlotSchema = z.enum([
  "breakfast",
  "lunch",
  "dinner",
  "snack",
  "unspecified",
]);
export type MealSlot = z.infer<typeof MealSlotSchema>;

export const MealLogUsedItemSchema = z.object({
  itemId: z.string().min(1).nullable(),
  name: z.string().min(1).max(120),
  quantity: z.number().finite().min(0).nullable(),
  unit: z.string().min(1).max(32).nullable(),
});
export type MealLogUsedItem = z.infer<typeof MealLogUsedItemSchema>;

export const MealLogSchema = z.object({
  id: z.string().min(1),
  mealDate: IsoDateStringSchema,
  mealSlot: MealSlotSchema,
  title: z.string().min(1).max(160),
  usedItems: z.array(MealLogUsedItemSchema),
  notes: z.string().max(500).nullable(),
  createdAt: IsoDateStringSchema,
});
export type MealLog = z.infer<typeof MealLogSchema>;

export const WorkingContextCandidateSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(160),
  usedItemIds: z.array(z.string().min(1)),
  missingItems: z.array(z.string().min(1)),
  estMinutes: z.number().int().min(1).max(360).nullable(),
  status: z.enum(["proposed", "rejected", "selected"]),
});
export type WorkingContextCandidate = z.infer<typeof WorkingContextCandidateSchema>;

export const WorkingContextSchema = z.object({
  conversationId: z.string().min(1),
  mealSlot: MealSlotSchema,
  servings: z.number().int().min(1).max(20).nullable(),
  maxPrepMinutes: z.number().int().min(5).max(240).nullable(),
  cravings: z.array(z.string().min(1).max(80)),
  exclusions: z.array(z.string().min(1).max(80)),
  prioritizeIngredients: z.array(z.string().min(1).max(80)),
  candidates: z.array(WorkingContextCandidateSchema),
  updatedAt: IsoDateStringSchema,
});
export type WorkingContext = z.infer<typeof WorkingContextSchema>;

export const ContextSummarySchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  confirmedDecisions: z.array(z.string().min(1)),
  rejectedOptions: z.array(z.string().min(1)),
  mentionedFacts: z.array(z.string().min(1)),
  openQuestions: z.array(z.string().min(1)),
  coveredUntilMessageId: z.string().min(1),
  createdAt: IsoDateStringSchema,
});
export type ContextSummary = z.infer<typeof ContextSummarySchema>;

export const ConversationSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(160),
  archivedAt: IsoDateStringSchema.nullable().default(null),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const MessageRoleSchema = z.enum([
  "user",
  "assistant",
  "tool",
  "system_note",
]);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  role: MessageRoleSchema,
  content: z.string(),
  toolName: z.string().min(1).nullable(),
  toolCallId: z.string().min(1).nullable(),
  metadata: z.record(z.unknown()).nullable(),
  createdAt: IsoDateStringSchema,
});
export type Message = z.infer<typeof MessageSchema>;

export const PendingActionTypeSchema = z.enum([
  "inventory_add",
  "inventory_adjust",
  "inventory_consume",
  "meal_log_record",
  "meal_adopt",
  "profile_update",
  "shopping_list_add",
]);
export type PendingActionType = z.infer<typeof PendingActionTypeSchema>;

export const PendingActionStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "expired",
]);
export type PendingActionStatus = z.infer<typeof PendingActionStatusSchema>;

export const PendingActionSchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  actionType: PendingActionTypeSchema,
  status: PendingActionStatusSchema,
  title: z.string().min(1).max(160),
  payload: z.record(z.unknown()),
  result: z.record(z.unknown()).nullable(),
  createdAt: IsoDateStringSchema,
  expiresAt: IsoDateStringSchema,
  decidedAt: IsoDateStringSchema.nullable(),
});
export type PendingAction = z.infer<typeof PendingActionSchema>;

export const AuditEventSchema = z.object({
  id: z.string().min(1),
  eventType: z.string().min(1).max(100),
  actor: z.enum(["user", "agent", "system"]),
  entityType: z.string().min(1).max(60).nullable(),
  entityId: z.string().min(1).nullable(),
  payload: z.record(z.unknown()),
  createdAt: IsoDateStringSchema,
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const UserRoleSchema = z.enum(["admin", "user"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserStatusSchema = z.enum(["active", "disabled"]);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const UserAccountSchema = z.object({
  id: z.string().regex(/^usr_[a-f0-9]{16}$/),
  username: z.string().regex(/^[a-zA-Z0-9_]{3,32}$/),
  role: UserRoleSchema,
  status: UserStatusSchema,
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type UserAccount = z.infer<typeof UserAccountSchema>;

export const ReceiptJobStatusSchema = z.enum([
  "queued",
  "processing",
  "succeeded",
  "failed",
]);
export type ReceiptJobStatus = z.infer<typeof ReceiptJobStatusSchema>;

export const ReceiptJobSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  sourceType: ReceiptSourceTypeSchema,
  objectKeys: z.array(z.string().min(1)).min(1),
  status: ReceiptJobStatusSchema,
  draftId: z.string().min(1).nullable(),
  currentStage: ReceiptPipelineStageSchema.nullable(),
  currentOperator: z.string().min(1).nullable(),
  errorCode: z.string().min(1).nullable(),
  errorMessage: z.string().nullable(),
  creditReservationId: z.string().min(1).nullable(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
  completedAt: IsoDateStringSchema.nullable(),
});
export type ReceiptJob = z.infer<typeof ReceiptJobSchema>;

export const CreditAccountSchema = z.object({
  userId: z.string().min(1),
  balanceCredits: z.number().int().min(0),
  frozenCredits: z.number().int().min(0),
  totalGrantedCredits: z.number().int().min(0),
  totalConsumedCredits: z.number().int().min(0),
  updatedAt: IsoDateStringSchema,
});
export type CreditAccount = z.infer<typeof CreditAccountSchema>;

export const CreditLedgerTypeSchema = z.enum([
  "initial_grant",
  "freeze",
  "settle",
  "refund",
  "admin_adjust",
]);
export type CreditLedgerType = z.infer<typeof CreditLedgerTypeSchema>;

export const CreditLedgerEntrySchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  type: CreditLedgerTypeSchema,
  amountCredits: z.number().int(),
  balanceAfter: z.number().int(),
  frozenAfter: z.number().int(),
  referenceType: z.string().min(1).nullable(),
  referenceId: z.string().min(1).nullable(),
  reason: z.string().max(300).nullable(),
  createdByUserId: z.string().min(1).nullable(),
  createdAt: IsoDateStringSchema,
});
export type CreditLedgerEntry = z.infer<typeof CreditLedgerEntrySchema>;

export const LlmUsageOperationSchema = z.enum([
  "chat",
  "vision",
  "summarize",
  "embedding",
]);
export type LlmUsageOperation = z.infer<typeof LlmUsageOperationSchema>;

export const LlmUsageLedgerSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().min(1),
  correlationId: z.string().min(1).nullable(),
  traceId: z.string().min(1),
  userId: z.string().min(1),
  operation: LlmUsageOperationSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  fallbackUsed: z.boolean(),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cacheReadTokens: z.number().int().min(0),
  ttftMs: z.number().int().min(0).nullable(),
  durationMs: z.number().int().min(0),
  costUsd: z.number().min(0),
  creditsCharged: z.number().int().min(0),
  status: z.enum(["ok", "error"]),
  errorCode: z.string().min(1).nullable(),
  createdAt: IsoDateStringSchema,
});
export type LlmUsageLedger = z.infer<typeof LlmUsageLedgerSchema>;

export const InviteCodeSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(6).max(64),
  createdByUserId: z.string().min(1),
  maxUses: z.number().int().min(1).max(1_000),
  usedCount: z.number().int().min(0),
  expiresAt: IsoDateStringSchema.nullable(),
  revokedAt: IsoDateStringSchema.nullable(),
  note: z.string().max(120).nullable(),
  createdAt: IsoDateStringSchema,
});
export type InviteCode = z.infer<typeof InviteCodeSchema>;

export const ShoppingListStatusSchema = z.enum([
  "pending",
  "purchased",
  "cancelled",
]);
export type ShoppingListStatus = z.infer<typeof ShoppingListStatusSchema>;

export const ShoppingListSourceSchema = z.enum([
  "manual",
  "agent_proposal",
  "low_stock",
]);
export type ShoppingListSource = z.infer<typeof ShoppingListSourceSchema>;

export const ShoppingListItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  normalizedName: z.string().min(1).max(120),
  category: z.string().min(1).max(60).default("other"),
  quantity: z.number().finite().positive().nullable(),
  unit: z.string().min(1).max(32).nullable(),
  status: ShoppingListStatusSchema,
  source: ShoppingListSourceSchema,
  notes: z.string().max(500).nullable(),
  linkedDraftId: z.string().min(1).nullable(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
  purchasedAt: IsoDateStringSchema.nullable(),
});
export type ShoppingListItem = z.infer<typeof ShoppingListItemSchema>;

export const ReminderChannelSchema = z.enum([
  "generic_json",
  "feishu",
  "wecom",
  "bark",
  "ntfy",
]);
export type ReminderChannel = z.infer<typeof ReminderChannelSchema>;

export const ReminderDeliveryStatusSchema = z.enum([
  "never",
  "sent",
  "failed",
  "skipped_empty",
]);
export type ReminderDeliveryStatus = z.infer<typeof ReminderDeliveryStatusSchema>;

export const ReminderSettingsSchema = z.object({
  enabled: z.boolean(),
  channel: ReminderChannelSchema,
  withinDays: z.number().int().min(1).max(14),
  remindHour: z.number().int().min(0).max(23),
  timezone: z.string().min(1).max(64),
  lastSentLocalDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  lastAttemptAt: IsoDateStringSchema.nullable(),
  lastStatus: ReminderDeliveryStatusSchema,
  lastError: z.string().max(500).nullable(),
  nextRetryAt: IsoDateStringSchema.nullable().optional().default(null),
  dailyFailCount: z.number().int().min(0).optional().default(0),
  updatedAt: IsoDateStringSchema,
});
export type ReminderSettings = z.infer<typeof ReminderSettingsSchema>;
