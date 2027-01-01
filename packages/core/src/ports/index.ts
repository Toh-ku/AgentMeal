import type {
  AgentSseEvent,
  AgentToolName,
  AuditEvent,
  ContextCompactionResult,
  ContextSummary,
  Conversation,
  CreditAccount,
  CreditLedgerEntry,
  IntakeDraft,
  InventoryItem,
  ListConversationsQuery,
  ListInventoryQuery,
  ListShoppingListQuery,
  LlmUsageLedger,
  MealLog,
  Message,
  OutboxEvent,
  PendingAction,
  PendingActionStatus,
  ReceiptImage,
  ReceiptJob,
  ReceiptPipelineStage,
  ReceiptSourceType,
  ReceiptStorageStats,
  ReminderChannel,
  ReminderDeliveryStatus,
  ReminderSettings,
  ShoppingListItem,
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
  runInTransaction<T>(fn: () => Promise<T>): Promise<T>;
}

export function runInOptionalTx<T>(
  tx: TransactionManager | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return tx ? tx.runInTransaction(fn) : fn();
}

export interface InventoryRepository {
  create(item: InventoryItem): Promise<InventoryItem>;
  createMany(items: InventoryItem[]): Promise<InventoryItem[]>;
  findById(id: string): Promise<InventoryItem | null>;
  findBySourceDraftId(draftId: string): Promise<InventoryItem[]>;
  list(query?: ListInventoryQuery): Promise<InventoryItem[]>;
  listExpiring(params: {
    maxExpiresAtIso: string;
    includeExpired: boolean;
    minExpiresAtIso?: string;
    limit: number;
  }): Promise<InventoryItem[]>;
  update(item: InventoryItem): Promise<InventoryItem>;
  delete(id: string): Promise<boolean>;
}

export interface IntakeDraftRepository {
  createReceiptImage(image: ReceiptImage): Promise<ReceiptImage>;
  findReceiptImageBySha256(sha256: string): Promise<ReceiptImage | null>;
  findReceiptImageByObjectKey?(
    objectKey: string,
  ): Promise<ReceiptImage | null>;
  getReceiptStorageStats(): Promise<ReceiptStorageStats>;
  listPurgeableReceiptImages(params: {
    olderThanIso?: string;
    includeFailed: boolean;
    includeCancelled: boolean;
  }): Promise<ReceiptImage[]>;
  markReceiptImagePurged(
    id: string,
    purgedAt: string,
  ): Promise<ReceiptImage | null>;
  deleteReceiptImage(id: string): Promise<boolean>;
  listOrphanReceiptImages(olderThanIso: string): Promise<ReceiptImage[]>;
  findLatestDraftByReceiptImageId(
    receiptImageId: string,
  ): Promise<IntakeDraft | null>;
  findReusableDraftByImageHashes(
    sha256List: string[],
  ): Promise<IntakeDraft | null>;
  createDraft(draft: IntakeDraft): Promise<IntakeDraft>;
  findDraftById(id: string): Promise<IntakeDraft | null>;
  updateDraft(draft: IntakeDraft): Promise<IntakeDraft>;
}

export interface ProfileRepository {
  get(): Promise<UserProfile | null>;
  save(profile: UserProfile): Promise<UserProfile>;
}

export interface AuditRepository {
  append(event: AuditEvent): Promise<AuditEvent>;
  listRecent(limit?: number): Promise<AuditEvent[]>;
}

export interface StoredWebhookSecrets {
  webhookUrl: string | null;
  authSecret: string | null;
  signingSecret?: string | null;
  updatedAt: string | null;
}

export interface WebhookSecretStore {
  getWebhookSecrets(): Promise<StoredWebhookSecrets | null>;
  saveWebhookSecrets(secrets: StoredWebhookSecrets): Promise<void>;
}

export interface ShoppingListRepository {
  create(item: ShoppingListItem): Promise<ShoppingListItem>;
  findById(id: string): Promise<ShoppingListItem | null>;
  findPendingByNormalizedName(
    normalizedName: string,
  ): Promise<ShoppingListItem | null>;
  findByLinkedDraftId(draftId: string): Promise<ShoppingListItem[]>;
  list(query?: ListShoppingListQuery): Promise<ShoppingListItem[]>;
  update(item: ShoppingListItem): Promise<ShoppingListItem>;
  delete(id: string): Promise<boolean>;
  deletePurchased(): Promise<number>;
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
  get(): Promise<ReminderSettings | null>;
  save(settings: ReminderSettings): Promise<ReminderSettings>;
  recordDeliveryOutcome(
    patch: ReminderDeliveryOutcomePatch,
  ): Promise<ReminderSettings>;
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
  getSummary(): Promise<WebhookCredentialsSummary>;
  validateUrl(url: string): Promise<void>;
  updateCredentials(
    patch: WebhookCredentialsPatch,
  ): Promise<WebhookCredentialsSummary>;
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
  create(log: MealLog): Promise<MealLog>;
  findById(id: string): Promise<MealLog | null>;
  listRecent(params: { sinceIso?: string; limit?: number }): Promise<MealLog[]>;
  delete(id: string): Promise<boolean>;
}

export interface SaveContextSummaryResult {
  saved: boolean;
  summary: ContextSummary;
}

export interface ConversationRepository {
  createConversation(conversation: Conversation): Promise<Conversation>;
  findConversationById(id: string): Promise<Conversation | null>;
  listConversations(options?: ListConversationsQuery): Promise<Conversation[]>;
  updateConversation(conversation: Conversation): Promise<Conversation>;
  deleteConversation(id: string): Promise<boolean>;
  appendMessage(message: Message): Promise<Message>;
  listMessages(conversationId: string): Promise<Message[]>;
  listMessagesAfter(
    conversationId: string,
    afterMessageId: string | null,
  ): Promise<Message[]>;
  getWorkingContext(conversationId: string): Promise<WorkingContext | null>;
  saveWorkingContext(context: WorkingContext): Promise<WorkingContext>;
  getLatestContextSummary(
    conversationId: string,
  ): Promise<ContextSummary | null>;
  saveContextSummary(
    summary: ContextSummary,
    options?: { expectedPreviousCoveredUntilMessageId?: string | null },
  ): Promise<SaveContextSummaryResult>;
}

export interface PendingActionRepository {
  create(action: PendingAction): Promise<PendingAction>;
  findById(id: string): Promise<PendingAction | null>;
  listByConversation(
    conversationId: string,
    status?: PendingActionStatus,
  ): Promise<PendingAction[]>;
  update(action: PendingAction): Promise<PendingAction>;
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
  onEvent?: (event: AgentSseEvent) => Promise<void> | void;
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

export interface ControlRepository {
  countAdmins(): Promise<number>;
  createUser(user: StoredUserRecord): Promise<StoredUserRecord>;
  findUserById(id: string): Promise<StoredUserRecord | null>;
  findUserByUsername(username: string): Promise<StoredUserRecord | null>;
  findUserByEmail(email: string): Promise<StoredUserRecord | null>;
  listUsers(): Promise<StoredUserRecord[]>;
  updateUser(
    id: string,
    patch: {
      status?: UserStatus;
      updatedAt: string;
    },
  ): Promise<StoredUserRecord | null>;

  createSession(session: StoredSessionRecord): Promise<StoredSessionRecord>;
  findSessionByTokenHash(tokenHash: string): Promise<StoredSessionRecord | null>;
  revokeSessionByTokenHash(tokenHash: string, revokedAt: string): Promise<void>;
  revokeAllSessionsForUser(userId: string, revokedAt: string): Promise<void>;
  deleteExpiredSessions(cutoffIso: string): Promise<number>;

  appendAdminAudit(event: AuditEvent): Promise<AuditEvent>;
  listRecentAdminAudits(limit?: number): Promise<AuditEvent[]>;

  listDueReminderUserIds?(nowIso: string): Promise<string[]>;
  listUsersWithOldReceipts?(olderThanIso: string): Promise<string[]>;
  listReceiptStorageBytesByUser?(): Promise<Map<string, number>>;
  expirePendingActions?(nowIso: string): Promise<number>;
  listUsersWithOrphanReceipts?(olderThanIso: string): Promise<string[]>;
  listActiveReceiptObjectKeys?(): Promise<Set<string>>;
  pruneOldRetentionRecords?(params: { cutoffIso: string }): Promise<{
    deletedAudits: number;
    deletedAdminAudits: number;
  }>;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, storedHash: string): Promise<boolean>;
}

// ============================================================================
// Distributed Cloud-Native Infrastructure Ports (v1.0.0)
// ============================================================================

export interface ObjectStorage {
  createPresignedUploadUrl(input: {
    objectKey: string;
    contentType: "image/jpeg" | "image/png" | "image/webp";
    maxBytes: number;
    expiresInSeconds: number;
  }): Promise<{
    uploadUrl: string;
    headers: Record<string, string>;
    expiresAt: string;
  }>;
  headObject(objectKey: string): Promise<{
    exists: boolean;
    sizeBytes: number;
    contentType?: string;
  }>;
  getObjectStream(objectKey: string): Promise<ReadableStream<Uint8Array>>;
  getObjectBytes(objectKey: string, maxBytes?: number): Promise<Uint8Array>;
  deleteObject(objectKey: string): Promise<void>;
  listObjects(prefix: string): Promise<
    Array<{
      objectKey: string;
      sizeBytes: number;
      lastModifiedAt: Date;
    }>
  >;
}

export interface EventBusMessage<T = unknown> {
  key: string;
  value: T;
  headers: Record<string, string>;
  offset: string;
  partition: number;
}

export interface EventBusSubscription {
  stop(): Promise<void>;
}

export interface EventBus {
  publish<T>(
    topic: string,
    key: string,
    payload: T,
    headers?: Record<string, string>,
  ): Promise<void>;
  subscribe<T>(params: {
    topic: string;
    groupId: string;
    handler: (msg: EventBusMessage<T>) => Promise<void>;
    dlqTopic?: string;
    maxRetries?: number;
  }): Promise<EventBusSubscription>;
}

export type JobQueue = EventBus;

export interface DistributedLockHandle {
  key: string;
  ownerToken: string;
  expiresAtMs: number;
}

export interface DistributedLock {
  acquire(key: string, ttlMs: number): Promise<DistributedLockHandle | null>;
  renew(
    handle: Pick<DistributedLockHandle, "key" | "ownerToken">,
    ttlMs: number,
  ): Promise<boolean>;
  release(
    handle: Pick<DistributedLockHandle, "key" | "ownerToken">,
  ): Promise<boolean>;
}

export interface RateLimiter {
  consume(
    key: string,
    limit: number,
    windowMs: number,
    nowMs?: number,
  ): Promise<{
    allowed: boolean;
    remaining: number;
    resetAtMs: number;
  }>;
}

export type IdempotencyBeginResult =
  | { status: "acquired" }
  | { status: "in_flight" }
  | { status: "conflict" }
  | { status: "completed"; statusCode: number; bodyJson: string };

export interface IdempotencyStore {
  begin(
    scopeKey: string,
    requestHash: string,
    ttlSeconds: number,
  ): Promise<IdempotencyBeginResult>;
  complete(
    scopeKey: string,
    requestHash: string,
    statusCode: number,
    bodyJson: string,
    ttlSeconds: number,
  ): Promise<void>;
  abort(scopeKey: string): Promise<void>;
}

export interface PubSub {
  publish(channel: string, message: string): Promise<void>;
  subscribe(
    channel: string,
    onMessage: (message: string) => void,
  ): Promise<() => Promise<void>>;
}

export interface CachedSessionEntry {
  user: UserAccount;
  expiresAt: string;
}

export interface SessionCache {
  get(tokenHash: string): Promise<CachedSessionEntry | null>;
  set(
    tokenHash: string,
    entry: CachedSessionEntry,
    ttlSeconds: number,
  ): Promise<void>;
  delete(tokenHash: string, userId?: string): Promise<void>;
  deleteAllForUser(userId: string): Promise<void>;
}

export type EmailVerificationPurpose = "register";

export type VerifyEmailCodeResult =
  | { status: "verified" }
  | { status: "not_found" }
  | { status: "invalid"; remainingAttempts: number }
  | { status: "locked" };

export interface EmailVerificationStore {
  acquireCooldown(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
    ttlSeconds: number,
  ): Promise<boolean>;
  releaseCooldown(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
  ): Promise<void>;
  saveChallenge(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
    codeHash: string,
    ttlSeconds: number,
    maxAttempts: number,
  ): Promise<void>;
  verifyAndConsume(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
    codeHash: string,
  ): Promise<VerifyEmailCodeResult>;
}

export interface SendEmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  signal?: AbortSignal;
}

export interface EmailSender {
  readonly providerName: string;
  send(message: SendEmailMessage): Promise<void>;
}

export interface OutboxRepository {
  append(
    event: Omit<
      OutboxEvent,
      "publishedAt" | "retryCount" | "nextRetryAt" | "lastError"
    >,
  ): Promise<OutboxEvent>;
  claimPendingBatch(limit: number, nowIso: string): Promise<OutboxEvent[]>;
  markPublished(id: string, publishedAt: string): Promise<void>;
  markRetryOrFailed(
    id: string,
    error: string,
    nextRetryAt: string | null,
  ): Promise<void>;
}

export interface ReceiptJobRepository {
  create(job: ReceiptJob): Promise<ReceiptJob>;
  findById(id: string): Promise<ReceiptJob | null>;
  claimForProcessing(
    id: string,
    updatedAt: string,
  ): Promise<ReceiptJob | null>;
  updateProgress(
    id: string,
    stage: ReceiptPipelineStage,
    operator: string,
    updatedAt: string,
  ): Promise<void>;
  markSucceeded(
    id: string,
    draftId: string,
    completedAt: string,
  ): Promise<ReceiptJob | null>;
  markFailed(
    id: string,
    errorCode: string,
    errorMessage: string,
    completedAt: string,
  ): Promise<ReceiptJob | null>;
  claimStaleJobs(
    staleBeforeIso: string,
    limit: number,
  ): Promise<ReceiptJob[]>;
}

export interface CreditRepository {
  ensureAccount(
    userId: string,
    initialCredits: number,
    nowIso: string,
  ): Promise<CreditAccount>;
  getAccount(userId: string): Promise<CreditAccount | null>;
  listLedger(userId: string, limit?: number): Promise<CreditLedgerEntry[]>;
  freezeCredits(params: {
    userId: string;
    amountCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }>;
  settleCredits(params: {
    userId: string;
    frozenAmountCredits: number;
    actualAmountCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }>;
  refundFrozenCredits(params: {
    userId: string;
    frozenAmountCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }>;
  adjustCredits(params: {
    userId: string;
    deltaCredits: number;
    reason: string;
    adminUserId: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }>;
  sumTotalConsumedCredits(): Promise<number>;
}

export interface LlmUsageLedgerRepository {
  record(entry: LlmUsageLedger): Promise<LlmUsageLedger>;
  sumCreditsByCorrelationId(correlationId: string): Promise<number>;
}

export interface LogSink {
  write(entry: Record<string, unknown>): Promise<void> | void;
}
