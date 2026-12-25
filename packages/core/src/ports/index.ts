import type {
  AgentSseEvent,
  AgentToolName,
  AuditEvent,
  ContextCompactionResult,
  ContextSummary,
  Conversation,
  IntakeDraft,
  InventoryItem,
  InviteCode,
  ListConversationsQuery,
  ListInventoryQuery,
  MealLog,
  Message,
  PendingAction,
  PendingActionStatus,
  ProviderKind,
  ReceiptImage,
  ReceiptSourceType,
  ReceiptStorageStats,
  ReminderChannel,
  ReminderDeliveryStatus,
  ReminderSettings,
  ShoppingListItem,
  ListShoppingListQuery,
  UserAccount,
  UserProfile,
  UserStatus,
  WorkingContext,
} from "@agent-meal/protocol";

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  nextId(prefix?: string): string;
}

export interface TransactionManager {
  runInTransaction<T>(fn: () => T): T;
}

export function runInOptionalTx<T>(
  tx: TransactionManager | undefined,
  fn: () => T,
): T {
  return tx ? tx.runInTransaction(fn) : fn();
}

export interface InventoryRepository {
  create(item: InventoryItem): InventoryItem;
  createMany(items: InventoryItem[]): InventoryItem[];
  findById(id: string): InventoryItem | null;
  findBySourceDraftId(draftId: string): InventoryItem[];
  list(query?: ListInventoryQuery): InventoryItem[];
  listExpiring(params: {
    maxExpiresAtIso: string;
    includeExpired: boolean;
    minExpiresAtIso?: string;
    limit: number;
  }): InventoryItem[];
  update(item: InventoryItem): InventoryItem;
  delete(id: string): boolean;
}

export interface IntakeDraftRepository {
  createReceiptImage(image: ReceiptImage): ReceiptImage;
  findReceiptImageBySha256(sha256: string): ReceiptImage | null;
  getReceiptStorageStats(): ReceiptStorageStats;
  listPurgeableReceiptImages(params: {
    olderThanIso?: string;
    includeFailed: boolean;
    includeCancelled: boolean;
  }): ReceiptImage[];
  markReceiptImagePurged(id: string, purgedAt: string): ReceiptImage | null;
  deleteReceiptImage(id: string): boolean;
  listOrphanReceiptImages(olderThanIso: string): ReceiptImage[];
  findLatestDraftByReceiptImageId(receiptImageId: string): IntakeDraft | null;
  findReusableDraftByImageHashes(sha256List: string[]): IntakeDraft | null;
  createDraft(draft: IntakeDraft): IntakeDraft;
  findDraftById(id: string): IntakeDraft | null;
  updateDraft(draft: IntakeDraft): IntakeDraft;
}

export interface ProfileRepository {
  get(): UserProfile | null;
  save(profile: UserProfile): UserProfile;
}

export interface AuditRepository {
  append(event: AuditEvent): AuditEvent;
  listRecent(limit?: number): AuditEvent[];
}

export interface SavedImageInfo {
  relativePath: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  sizeBytes: number;
}

export interface StoredImageFileEntry {
  relativePath: string;
  mtimeMs: number;
  sizeBytes: number;
}

export interface ImageStore {
  saveImage(input: {
    id: string;
    bytes: Uint8Array;
    declaredMimeType?: string;
    createdAt: Date;
  }): Promise<SavedImageInfo>;
  purgeImage(relativePath: string): Promise<void>;
  listStoredImages?(): Promise<StoredImageFileEntry[]>;
  removeEmptyMonthDirs?(): Promise<number>;
}

export interface StoredProviderSettings {
  provider: ProviderKind;
  baseUrl: string | null;
  chatModel: string;
  visionModel: string;
  apiKey: string | null;
  visionProvider: ProviderKind | null;
  visionBaseUrl: string | null;
  visionApiKey: string | null;
  updatedAt: string | null;
}

export interface SecretStore {
  getProviderSettings(): StoredProviderSettings | null;
  saveProviderSettings(settings: StoredProviderSettings): void;
}

export interface StoredWebhookSecrets {
  webhookUrl: string | null;
  authSecret: string | null;
  signingSecret?: string | null;
  updatedAt: string | null;
}

export interface WebhookSecretStore {
  getWebhookSecrets(): StoredWebhookSecrets | null;
  saveWebhookSecrets(secrets: StoredWebhookSecrets): void;
}

export interface ShoppingListRepository {
  create(item: ShoppingListItem): ShoppingListItem;
  findById(id: string): ShoppingListItem | null;
  findPendingByNormalizedName(normalizedName: string): ShoppingListItem | null;
  findByLinkedDraftId(draftId: string): ShoppingListItem[];
  list(query?: ListShoppingListQuery): ShoppingListItem[];
  update(item: ShoppingListItem): ShoppingListItem;
  delete(id: string): boolean;
  deletePurchased(): number;
}

export interface ReminderDeliveryOutcomePatch {
  lastSentLocalDate?: string | null;
  lastAttemptAt: string;
  lastStatus: ReminderDeliveryStatus;
  lastError: string | null;
  nextRetryAt: string | null;
  dailyFailCount: number;
  updatedAt: string;
}

export interface ReminderSettingsRepository {
  get(): ReminderSettings | null;
  save(settings: ReminderSettings): ReminderSettings;
  recordDeliveryOutcome(patch: ReminderDeliveryOutcomePatch): ReminderSettings;
}

export interface WebhookExpiringItemSummary {
  name: string;
  quantity: number;
  unit: string;
  daysRemaining: number;
  isExpired: boolean;
}

export interface WebhookDispatchRequest {
  url: string;
  channel: ReminderChannel;
  title: string;
  body: string;
  items: WebhookExpiringItemSummary[];
  authSecret: string | null;
  signingSecret?: string | null;
  isTest: boolean;
  signal?: AbortSignal;
}

export interface WebhookDispatchResult {
  ok: boolean;
  statusCode?: number;
  errorMessage?: string;
}

export interface WebhookSender {
  validateUrl(url: string): Promise<void>;
  send(request: WebhookDispatchRequest): Promise<WebhookDispatchResult>;
}

export interface WebhookCredentialsSummary {
  webhookUrlConfigured: boolean;
  webhookUrlMasked: string | null;
  authSecretConfigured: boolean;
  signingSecretConfigured: boolean;
}

export interface WebhookCredentialsPatch {
  webhookUrl?: string | null;
  authSecret?: string | null;
  signingSecret?: string | null;
  updatedAt: string;
}

/**
 * Adapter-side boundary for tenant webhook credentials and outbound dispatch.
 * Keeps decrypted webhook URLs and Bearer secrets out of `packages/core`.
 */
export interface ReminderWebhookGateway {
  getSummary(): WebhookCredentialsSummary;
  validateUrl(url: string): Promise<void>;
  updateCredentials(patch: WebhookCredentialsPatch): WebhookCredentialsSummary;
  dispatch(input: {
    channel: ReminderChannel;
    title: string;
    body: string;
    items: WebhookExpiringItemSummary[];
    isTest: boolean;
    signal?: AbortSignal;
  }): Promise<WebhookDispatchResult>;
}

export interface VisionReceiptImageInput {
  bytes: Uint8Array;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
}

export interface VisionIntakeProvider {
  extractReceipt(input: {
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    images?: VisionReceiptImageInput[];
    sourceType: ReceiptSourceType;
    signal?: AbortSignal;
  }): Promise<unknown>;
}

export interface MealLogRepository {
  create(log: MealLog): MealLog;
  findById(id: string): MealLog | null;
  listRecent(params: { sinceIso?: string; limit?: number }): MealLog[];
  delete(id: string): boolean;
}

export interface ConversationRepository {
  createConversation(conversation: Conversation): Conversation;
  findConversationById(id: string): Conversation | null;
  listConversations(options?: ListConversationsQuery): Conversation[];
  updateConversation(conversation: Conversation): Conversation;
  deleteConversation(id: string): boolean;
  appendMessage(message: Message): Message;
  listMessages(conversationId: string): Message[];
  listMessagesAfter(
    conversationId: string,
    afterMessageId: string | null,
  ): Message[];
  getWorkingContext(conversationId: string): WorkingContext | null;
  saveWorkingContext(context: WorkingContext): WorkingContext;
  getLatestContextSummary(conversationId: string): ContextSummary | null;
  saveContextSummary(summary: ContextSummary): ContextSummary;
}

export interface PendingActionRepository {
  create(action: PendingAction): PendingAction;
  findById(id: string): PendingAction | null;
  listByConversation(
    conversationId: string,
    status?: PendingActionStatus,
  ): PendingAction[];
  update(action: PendingAction): PendingAction;
}

export interface ContextSummarizer {
  summarize(input: {
    previousSummary: ContextSummary | null;
    messagesToCompact: Message[];
    workingContext: WorkingContext;
  }): Promise<ContextCompactionResult>;
}

export interface AgentToolExecutionResult {
  content: unknown;
  isError?: boolean;
  workingContext?: WorkingContext;
  createdPendingAction?: PendingAction;
}

export interface AgentToolDefinition {
  name: AgentToolName;
  description: string;
  permissionLevel: "read" | "session_write" | "mutate_proposal";
  execute(
    rawArgs: unknown,
    ctx: { conversationId: string },
  ): Promise<AgentToolExecutionResult> | AgentToolExecutionResult;
}

export interface AgentTurnInput {
  conversationId: string;
  systemPrompt: string;
  historyMessages: Message[];
  userMessage: Message;
  tailStateContext?: string | null;
  tools: AgentToolDefinition[];
  maxToolRounds: number;
  allergens: string[];
  onEvent?: (event: AgentSseEvent) => void;
  signal?: AbortSignal;
}

export interface AgentTurnOutput {
  assistantText: string;
  toolMessages: Array<{
    toolCallId: string;
    toolName: string;
    result: unknown;
    isError: boolean;
  }>;
  createdPendingActions: PendingAction[];
  latestWorkingContext?: WorkingContext;
  allergenBlockedReasons: string[];
  aborted?: boolean;
}

export interface AgentRuntime {
  runTurn(input: AgentTurnInput): Promise<AgentTurnOutput>;
}

export interface StoredUserRecord extends UserAccount {
  passwordHash: string;
}

export interface StoredSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface DailyQuotaUsage {
  userId: string;
  usageDate: string;
  chatCount: number;
  visionCount: number;
}

export interface ControlRepository {
  countAdmins(): number;
  createUser(user: StoredUserRecord): StoredUserRecord;
  findUserById(id: string): StoredUserRecord | null;
  findUserByUsername(username: string): StoredUserRecord | null;
  listUsers(): StoredUserRecord[];
  updateUser(
    id: string,
    patch: {
      status?: UserStatus;
      dailyChatQuota?: number;
      dailyVisionQuota?: number;
      updatedAt: string;
    },
  ): StoredUserRecord | null;

  createSession(session: StoredSessionRecord): StoredSessionRecord;
  findSessionByTokenHash(tokenHash: string): StoredSessionRecord | null;
  revokeSessionByTokenHash(tokenHash: string, revokedAt: string): void;
  revokeAllSessionsForUser(userId: string, revokedAt: string): void;
  deleteExpiredSessions(cutoffIso: string): number;

  createInvite(invite: InviteCode): InviteCode;
  findInviteByCode(code: string): InviteCode | null;
  listInvites(): InviteCode[];
  revokeInvite(id: string, revokedAt: string): InviteCode | null;
  incrementInviteUsedCount(id: string): InviteCode | null;

  getDailyQuotaUsage(userId: string, usageDate: string): DailyQuotaUsage;
  listDailyQuotaUsageByDate(usageDate: string): DailyQuotaUsage[];
  incrementDailyQuotaUsage(
    userId: string,
    usageDate: string,
    kind: "chat" | "vision",
  ): DailyQuotaUsage;
  decrementDailyQuotaUsage(
    userId: string,
    usageDate: string,
    kind: "chat" | "vision",
  ): DailyQuotaUsage;

  appendAdminAudit(event: AuditEvent): AuditEvent;
  listRecentAdminAudits(limit?: number): AuditEvent[];

  listDueReminderUserIds?(nowIso: string): string[];
  listUsersWithOldReceipts?(olderThanIso: string): string[];
  listReceiptStorageBytesByUser?(): Map<string, number>;
  expirePendingActions?(nowIso: string): number;
  listUsersWithOrphanReceipts?(olderThanIso: string): string[];
  listActiveReceiptRelativePaths?(): Set<string>;
  pruneOldRetentionRecords?(params: {
    cutoffIso: string;
    cutoffDate: string;
  }): {
    deletedAudits: number;
    deletedAdminAudits: number;
    deletedQuotaRows: number;
  };
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, storedHash: string): Promise<boolean>;
}
