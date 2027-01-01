import crypto from "node:crypto";
import type {
  AuditEvent,
  ContextSummary,
  Conversation,
  CreditAccount,
  CreditLedgerEntry,
  IntakeDraft,
  InventoryItem,
  ListConversationsQuery,
  ListInventoryQuery,
  ListShoppingListQuery,
  MealLog,
  Message,
  PendingAction,
  PendingActionStatus,
  ReceiptImage,
  ReceiptJob,
  ReceiptPipelineStage,
  ReceiptStorageStats,
  ReminderSettings,
  ShoppingListItem,
  UserProfile,
  UserStatus,
  WorkingContext,
} from "@agent-meal/protocol";
import {
  AppError,
  type AuditRepository,
  type CachedSessionEntry,
  type ControlRepository,
  type ConversationRepository,
  type CreditRepository,
  type EmailSender,
  type EmailVerificationPurpose,
  type EmailVerificationStore,
  type EventBus,
  type EventBusMessage,
  type EventBusSubscription,
  type IdempotencyBeginResult,
  type IdempotencyStore,
  type IntakeDraftRepository,
  type InventoryRepository,
  type MealLogRepository,
  type ObjectStorage,
  type PendingActionRepository,
  type ProfileRepository,
  type RateLimiter,
  type ReceiptJobRepository,
  type ReminderDeliveryOutcomePatch,
  type ReminderSettingsRepository,
  type SendEmailMessage,
  type SessionCache,
  type ShoppingListRepository,
  type StoredSessionRecord,
  type StoredUserRecord,
  type StoredWebhookSecrets,
  type TransactionManager,
  type VerifyEmailCodeResult,
  type WebhookSecretStore,
} from "@agent-meal/core";
import type {
  ConversationRunRedisStore,
  CreateServerAppOptions,
  RunEventPubSub,
  ServerTenantRepos,
} from "../src/index.js";

export const TEST_MASTER_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

export const SAMPLE_JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

export interface InMemoryServerInfra {
  options: CreateServerAppOptions;
  objects: Map<
    string,
    { bytes: Uint8Array; contentType: string; lastModifiedAt: Date }
  >;
  publishedKafka: Array<{
    topic: string;
    key: string;
    payload: unknown;
    headers?: Record<string, string>;
  }>;
  publishedPubSub: Array<{ channel: string; message: string }>;
  kvStore: Map<string, string>;
  setStore: Map<string, Set<string>>;
  runEvents: Map<string, string[]>;
  sessionCacheEntries: Map<string, CachedSessionEntry>;
  sentEmails: SendEmailMessage[];
  failNextEmailSend: boolean;
  sessionDbLookups: number;
  failSessionCache: boolean;
  failNextKafkaPublish: boolean;
  pgHealthy: boolean;
  redisHealthy: boolean;
  kafkaHealthy: boolean;
  s3Healthy: boolean;
  gatewayReady: boolean;
  emitPubSubMessage: (channel: string, message: string) => void;
  appendRunEventAndPublish: (runId: string, payload: string) => Promise<void>;
  setReceiptJobDirect: (job: ReceiptJob) => void;
  seedIntakeDraft: (userId: string, draft: IntakeDraft) => void;
  seedPendingAction: (
    userId: string,
    conversation: Conversation,
    action: PendingAction,
  ) => void;
}

export function createInMemoryServerDeps(
  overrides: Partial<CreateServerAppOptions> = {},
): InMemoryServerInfra {
  const users = new Map<string, StoredUserRecord>();
  const sessions = new Map<string, StoredSessionRecord>();
  const adminAudits: AuditEvent[] = [];

  const creditAccounts = new Map<string, CreditAccount>();
  const creditLedgers: CreditLedgerEntry[] = [];

  const objects = new Map<
    string,
    { bytes: Uint8Array; contentType: string; lastModifiedAt: Date }
  >();
  const publishedKafka: InMemoryServerInfra["publishedKafka"] = [];
  const publishedPubSub: InMemoryServerInfra["publishedPubSub"] = [];
  const kvStore = new Map<string, string>();
  const setStore = new Map<string, Set<string>>();
  const runEvents = new Map<string, string[]>();
  const idempotencyEntries = new Map<
    string,
    {
      state: "processing" | "completed";
      requestHash: string;
      statusCode: number;
      bodyJson: string;
    }
  >();
  const rateHits = new Map<string, number[]>();
  const pubSubListeners = new Map<string, Set<(msg: string) => void>>();
  const sessionCacheEntries = new Map<string, CachedSessionEntry>();
  const userSessionHashes = new Map<string, Set<string>>();
  const sentEmails: SendEmailMessage[] = [];
  const emailCooldowns = new Map<string, number>();
  const emailChallenges = new Map<
    string,
    { codeHash: string; expiresAtMs: number; attempts: number; maxAttempts: number }
  >();

  const receiptJobsById = new Map<string, ReceiptJob>();

  interface TenantMemState {
    inventory: Map<string, InventoryItem>;
    receiptImages: Map<string, ReceiptImage>;
    drafts: Map<string, IntakeDraft>;
    profile: UserProfile | null;
    audits: AuditEvent[];
    shopping: Map<string, ShoppingListItem>;
    reminderSettings: ReminderSettings | null;
    mealLogs: Map<string, MealLog>;
    conversations: Map<string, Conversation>;
    messages: Message[];
    workingContexts: Map<string, WorkingContext>;
    summaries: ContextSummary[];
    pendingActions: Map<string, PendingAction>;
    webhookSecrets: StoredWebhookSecrets | null;
  }

  function defaultWc(conversationId: string): WorkingContext {
    return {
      conversationId,
      mealSlot: "unspecified",
      servings: null,
      maxPrepMinutes: null,
      cravings: [],
      exclusions: [],
      prioritizeIngredients: [],
      candidates: [],
      updatedAt: new Date().toISOString(),
    };
  }

  const tenantStates = new Map<string, TenantMemState>();
  const getTenantState = (userId: string): TenantMemState => {
    let state = tenantStates.get(userId);
    if (!state) {
      state = {
        inventory: new Map(),
        receiptImages: new Map(),
        drafts: new Map(),
        profile: null,
        audits: [],
        shopping: new Map(),
        reminderSettings: null,
        mealLogs: new Map(),
        conversations: new Map(),
        messages: [],
        workingContexts: new Map(),
        summaries: [],
        pendingActions: new Map(),
        webhookSecrets: null,
      };
      tenantStates.set(userId, state);
    }
    return state;
  };

  const txManager: TransactionManager = {
    runInTransaction: (fn) => fn(),
  };

  const controlRepo: ControlRepository = {
    async countAdmins() {
      let count = 0;
      for (const u of users.values()) {
        if (u.role === "admin") count += 1;
      }
      return count;
    },
    async createUser(user) {
      users.set(user.id, { ...user });
      return { ...user };
    },
    async findUserById(id) {
      const found = users.get(id);
      return found ? { ...found } : null;
    },
    async findUserByUsername(username) {
      const lower = username.toLowerCase();
      for (const u of users.values()) {
        if (u.username.toLowerCase() === lower) return { ...u };
      }
      return null;
    },
    async findUserByEmail(email) {
      const lower = email.toLowerCase();
      for (const u of users.values()) {
        if (u.email && u.email.toLowerCase() === lower) return { ...u };
      }
      return null;
    },
    async listUsers() {
      return [...users.values()].map((u) => ({ ...u }));
    },
    async updateUser(id, patch: { status?: UserStatus; updatedAt: string }) {
      const existing = users.get(id);
      if (!existing) return null;
      const updated: StoredUserRecord = {
        ...existing,
        status: patch.status ?? existing.status,
        updatedAt: patch.updatedAt,
      };
      users.set(id, updated);
      return { ...updated };
    },
    async createSession(session) {
      sessions.set(session.tokenHash, { ...session });
      return { ...session };
    },
    async findSessionByTokenHash(tokenHash) {
      infra.sessionDbLookups += 1;
      const s = sessions.get(tokenHash);
      return s ? { ...s } : null;
    },
    async revokeSessionByTokenHash(tokenHash, revokedAt) {
      const s = sessions.get(tokenHash);
      if (s && !s.revokedAt) {
        sessions.set(tokenHash, { ...s, revokedAt });
      }
    },
    async revokeAllSessionsForUser(userId, revokedAt) {
      for (const [hash, s] of sessions) {
        if (s.userId === userId && !s.revokedAt) {
          sessions.set(hash, { ...s, revokedAt });
        }
      }
    },
    async deleteExpiredSessions() {
      return 0;
    },
    async appendAdminAudit(event) {
      adminAudits.push(event);
      return event;
    },
    async listRecentAdminAudits(limit = 50) {
      return adminAudits.slice(-limit).reverse();
    },
    async listReceiptStorageBytesByUser() {
      const map = new Map<string, number>();
      for (const [uid, st] of tenantStates) {
        let sum = 0;
        for (const img of st.receiptImages.values()) {
          if (!img.purgedAt) sum += img.sizeBytes;
        }
        map.set(uid, sum);
      }
      return map;
    },
  };

  const creditRepo: CreditRepository = {
    async ensureAccount(userId, initialCredits, nowIso) {
      const existing = creditAccounts.get(userId);
      if (existing) return { ...existing };
      const acc: CreditAccount = {
        userId,
        balanceCredits: initialCredits,
        frozenCredits: 0,
        totalGrantedCredits: initialCredits,
        totalConsumedCredits: 0,
        updatedAt: nowIso,
      };
      creditAccounts.set(userId, acc);
      creditLedgers.push({
        id: `cled_${crypto.randomBytes(6).toString("hex")}`,
        userId,
        type: "initial_grant",
        amountCredits: initialCredits,
        balanceAfter: initialCredits,
        frozenAfter: 0,
        referenceType: "account_init",
        referenceId: userId,
        reason: "新用户初始额度赠送",
        createdByUserId: null,
        createdAt: nowIso,
      });
      return { ...acc };
    },
    async getAccount(userId) {
      const acc = creditAccounts.get(userId);
      return acc ? { ...acc } : null;
    },
    async listLedger(userId, limit = 20) {
      return creditLedgers
        .filter((e) => e.userId === userId)
        .slice(-limit)
        .reverse();
    },
    async freezeCredits(params) {
      const acc = creditAccounts.get(params.userId);
      if (!acc) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Account not found",
          statusCode: 404,
        });
      }
      const nextFrozen = acc.frozenCredits + params.amountCredits;
      const updated: CreditAccount = {
        ...acc,
        frozenCredits: nextFrozen,
        updatedAt: params.nowIso,
      };
      creditAccounts.set(params.userId, updated);
      const entry: CreditLedgerEntry = {
        id: `cled_${crypto.randomBytes(6).toString("hex")}`,
        userId: params.userId,
        type: "freeze",
        amountCredits: -params.amountCredits,
        balanceAfter: updated.balanceCredits,
        frozenAfter: nextFrozen,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        reason: params.reason,
        createdByUserId: null,
        createdAt: params.nowIso,
      };
      creditLedgers.push(entry);
      return { account: { ...updated }, ledgerEntry: entry };
    },
    async settleCredits(params) {
      const acc = creditAccounts.get(params.userId)!;
      const released = Math.min(acc.frozenCredits, params.frozenAmountCredits);
      const nextFrozen = acc.frozenCredits - released;
      const actual = Math.min(
        acc.balanceCredits - nextFrozen,
        params.actualAmountCredits,
      );
      const updated: CreditAccount = {
        ...acc,
        balanceCredits: acc.balanceCredits - actual,
        frozenCredits: nextFrozen,
        totalConsumedCredits: acc.totalConsumedCredits + actual,
        updatedAt: params.nowIso,
      };
      creditAccounts.set(params.userId, updated);
      const entry: CreditLedgerEntry = {
        id: `cled_${crypto.randomBytes(6).toString("hex")}`,
        userId: params.userId,
        type: "settle",
        amountCredits: -actual,
        balanceAfter: updated.balanceCredits,
        frozenAfter: nextFrozen,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        reason: params.reason,
        createdByUserId: null,
        createdAt: params.nowIso,
      };
      creditLedgers.push(entry);
      return { account: { ...updated }, ledgerEntry: entry };
    },
    async refundFrozenCredits(params) {
      const acc = creditAccounts.get(params.userId)!;
      const released = Math.min(acc.frozenCredits, params.frozenAmountCredits);
      const nextFrozen = acc.frozenCredits - released;
      const updated: CreditAccount = {
        ...acc,
        frozenCredits: nextFrozen,
        updatedAt: params.nowIso,
      };
      creditAccounts.set(params.userId, updated);
      const entry: CreditLedgerEntry = {
        id: `cled_${crypto.randomBytes(6).toString("hex")}`,
        userId: params.userId,
        type: "refund",
        amountCredits: 0,
        balanceAfter: updated.balanceCredits,
        frozenAfter: nextFrozen,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        reason: params.reason,
        createdByUserId: null,
        createdAt: params.nowIso,
      };
      creditLedgers.push(entry);
      return { account: { ...updated }, ledgerEntry: entry };
    },
    async adjustCredits(params) {
      const acc = creditAccounts.get(params.userId)!;
      const nextBalance = acc.balanceCredits + params.deltaCredits;
      const updated: CreditAccount = {
        ...acc,
        balanceCredits: nextBalance,
        totalGrantedCredits:
          acc.totalGrantedCredits +
          (params.deltaCredits > 0 ? params.deltaCredits : 0),
        updatedAt: params.nowIso,
      };
      creditAccounts.set(params.userId, updated);
      const entry: CreditLedgerEntry = {
        id: `cled_${crypto.randomBytes(6).toString("hex")}`,
        userId: params.userId,
        type: "admin_adjust",
        amountCredits: params.deltaCredits,
        balanceAfter: nextBalance,
        frozenAfter: updated.frozenCredits,
        referenceType: null,
        referenceId: null,
        reason: params.reason,
        createdByUserId: params.adminUserId,
        createdAt: params.nowIso,
      };
      creditLedgers.push(entry);
      return { account: { ...updated }, ledgerEntry: entry };
    },
    async sumTotalConsumedCredits() {
      let sum = 0;
      for (const acc of creditAccounts.values()) {
        sum += acc.totalConsumedCredits;
      }
      return sum;
    },
  };

  const emitPubSubMessage = (channel: string, message: string) => {
    const handlers = pubSubListeners.get(channel);
    if (!handlers) return;
    for (const h of [...handlers]) {
      h(message);
    }
  };

  const pubSub: RunEventPubSub & { checkHealth: () => Promise<boolean> } = {
    async publish(channel, message) {
      publishedPubSub.push({ channel, message });
      emitPubSubMessage(channel, message);
    },
    async subscribe(channel, onMessage) {
      let set = pubSubListeners.get(channel);
      if (!set) {
        set = new Set();
        pubSubListeners.set(channel, set);
      }
      set.add(onMessage);
      return async () => {
        set?.delete(onMessage);
      };
    },
    async readRunEvents(runId, start = 0, stop = -1) {
      const arr = runEvents.get(runId) ?? [];
      if (stop < 0) return arr.slice(start);
      return arr.slice(start, stop + 1);
    },
    async checkHealth() {
      return infra.redisHealthy;
    },
  };

  const conversationRunStore: ConversationRunRedisStore = {
    async setActiveConversationNx(userId, conversationId, value) {
      const key = `conv:active:${userId}:${conversationId}`;
      if (kvStore.has(key)) return false;
      kvStore.set(key, value);
      return true;
    },
    async getActiveConversation(userId, conversationId) {
      return kvStore.get(`conv:active:${userId}:${conversationId}`) ?? null;
    },
    async deleteActiveConversation(userId, conversationId) {
      kvStore.delete(`conv:active:${userId}:${conversationId}`);
    },
    async listActiveConversationKeys(userId) {
      const prefix = `conv:active:${userId}:`;
      const out: Array<{ conversationId: string; rawValue: string }> = [];
      for (const [k, v] of kvStore) {
        if (k.startsWith(prefix)) {
          out.push({ conversationId: k.slice(prefix.length), rawValue: v });
        }
      }
      return out;
    },
    async addUserActiveRun(userId, runId) {
      let set = setStore.get(`user:active_runs:${userId}`);
      if (!set) {
        set = new Set();
        setStore.set(`user:active_runs:${userId}`, set);
      }
      set.add(runId);
    },
    async listUserActiveRuns(userId) {
      return [...(setStore.get(`user:active_runs:${userId}`) ?? [])];
    },
    async removeUserActiveRun(userId, runId) {
      setStore.get(`user:active_runs:${userId}`)?.delete(runId);
    },
    async setRunMeta(runId, json) {
      kvStore.set(`run:meta:${runId}`, json);
    },
    async getRunMeta(runId) {
      return kvStore.get(`run:meta:${runId}`) ?? null;
    },
    async deleteRunMeta(runId) {
      kvStore.delete(`run:meta:${runId}`);
    },
    async setRunCancelled(runId) {
      kvStore.set(`run:cancel:${runId}`, "1");
    },
  };

  const objectStorage: ObjectStorage & { checkHealth: () => Promise<boolean> } =
    {
      async createPresignedUploadUrl(input) {
        return {
          uploadUrl: `http://localhost:8080/s3/agentmeal-receipts/${input.objectKey}?X-Amz-Signature=test`,
          headers: { "Content-Type": input.contentType },
          expiresAt: new Date(
            Date.now() + input.expiresInSeconds * 1000,
          ).toISOString(),
        };
      },
      async headObject(objectKey) {
        const found = objects.get(objectKey);
        if (!found) return { exists: false, sizeBytes: 0 };
        return {
          exists: true,
          sizeBytes: found.bytes.byteLength,
          contentType: found.contentType,
        };
      },
      async getObjectStream(objectKey) {
        const found = objects.get(objectKey);
        if (!found) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Not found",
            statusCode: 404,
          });
        }
        return new ReadableStream({
          start(controller) {
            controller.enqueue(found.bytes);
            controller.close();
          },
        });
      },
      async getObjectBytes(objectKey) {
        const found = objects.get(objectKey);
        if (!found) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Not found",
            statusCode: 404,
          });
        }
        return found.bytes;
      },
      async deleteObject(objectKey) {
        objects.delete(objectKey);
      },
      async listObjects(prefix) {
        const out: Array<{
          objectKey: string;
          sizeBytes: number;
          lastModifiedAt: Date;
        }> = [];
        for (const [k, v] of objects) {
          if (k.startsWith(prefix)) {
            out.push({
              objectKey: k,
              sizeBytes: v.bytes.byteLength,
              lastModifiedAt: v.lastModifiedAt,
            });
          }
        }
        return out;
      },
      async checkHealth() {
        return infra.s3Healthy;
      },
    };

  const eventBus: EventBus & { checkHealth: () => Promise<boolean> } = {
    async publish(topic, key, payload, headers) {
      if (infra.failNextKafkaPublish) {
        infra.failNextKafkaPublish = false;
        throw new Error("Simulated Kafka broker error");
      }
      publishedKafka.push({ topic, key, payload, headers });
    },
    async subscribe<T>(_params: {
      topic: string;
      groupId: string;
      handler: (msg: EventBusMessage<T>) => Promise<void>;
    }): Promise<EventBusSubscription> {
      return { stop: async () => {} };
    },
    async checkHealth() {
      return infra.kafkaHealthy;
    },
  };

  const idempotencyStore: IdempotencyStore = {
    async begin(scopeKey, requestHash): Promise<IdempotencyBeginResult> {
      const existing = idempotencyEntries.get(scopeKey);
      if (!existing) {
        idempotencyEntries.set(scopeKey, {
          state: "processing",
          requestHash,
          statusCode: 0,
          bodyJson: "",
        });
        return { status: "acquired" };
      }
      if (existing.requestHash !== requestHash) {
        return { status: "conflict" };
      }
      if (existing.state === "processing") {
        return { status: "in_flight" };
      }
      return {
        status: "completed",
        statusCode: existing.statusCode,
        bodyJson: existing.bodyJson,
      };
    },
    async complete(scopeKey, requestHash, statusCode, bodyJson) {
      idempotencyEntries.set(scopeKey, {
        state: "completed",
        requestHash,
        statusCode,
        bodyJson,
      });
    },
    async abort(scopeKey) {
      const existing = idempotencyEntries.get(scopeKey);
      if (existing?.state === "processing") {
        idempotencyEntries.delete(scopeKey);
      }
    },
  };

  const rateLimiter: RateLimiter = {
    async consume(key, limit, windowMs, nowMs = Date.now()) {
      const cutoff = nowMs - windowMs;
      const recent = (rateHits.get(key) ?? []).filter((ts) => ts > cutoff);
      if (recent.length >= limit) {
        rateHits.set(key, recent);
        return {
          allowed: false,
          remaining: 0,
          resetAtMs: (recent[0] ?? nowMs) + windowMs,
        };
      }
      recent.push(nowMs);
      rateHits.set(key, recent);
      return {
        allowed: true,
        remaining: Math.max(0, limit - recent.length),
        resetAtMs: nowMs + windowMs,
      };
    },
  };

  const tenantReposFactory = (userId: string): ServerTenantRepos => {
    const state = getTenantState(userId);
    const inventory: InventoryRepository = {
      async create(item) {
        state.inventory.set(item.id, item);
        return item;
      },
      async createMany(items) {
        for (const item of items) state.inventory.set(item.id, item);
        return items;
      },
      async findById(id) {
        return state.inventory.get(id) ?? null;
      },
      async findBySourceDraftId(draftId) {
        return [...state.inventory.values()].filter(
          (i) => i.sourceDraftId === draftId,
        );
      },
      async list(query?: ListInventoryQuery) {
        let items = [...state.inventory.values()];
        if (query?.status) items = items.filter((i) => i.status === query.status);
        return items;
      },
      async listExpiring() {
        return [];
      },
      async update(item) {
        state.inventory.set(item.id, item);
        return item;
      },
      async delete(id) {
        return state.inventory.delete(id);
      },
    };
    const drafts: IntakeDraftRepository = {
      async createReceiptImage(img) {
        state.receiptImages.set(img.id, img);
        return img;
      },
      async findReceiptImageBySha256(sha) {
        for (const img of state.receiptImages.values()) {
          if (img.sha256 === sha) return img;
        }
        return null;
      },
      async getReceiptStorageStats(): Promise<ReceiptStorageStats> {
        let unpurgedCount = 0;
        let unpurgedBytes = 0;
        let purgedCount = 0;
        for (const img of state.receiptImages.values()) {
          if (img.purgedAt) purgedCount += 1;
          else {
            unpurgedCount += 1;
            unpurgedBytes += img.sizeBytes;
          }
        }
        return {
          unpurgedCount,
          unpurgedBytes,
          purgedCount,
          purgeableCount: 0,
          purgeableBytes: 0,
        };
      },
      async listPurgeableReceiptImages() {
        return [];
      },
      async markReceiptImagePurged(id, purgedAt) {
        const img = state.receiptImages.get(id);
        if (!img) return null;
        const updated = { ...img, purgedAt };
        state.receiptImages.set(id, updated);
        return updated;
      },
      async deleteReceiptImage(id) {
        return state.receiptImages.delete(id);
      },
      async listOrphanReceiptImages() {
        return [];
      },
      async findLatestDraftByReceiptImageId() {
        return null;
      },
      async findReusableDraftByImageHashes() {
        return null;
      },
      async createDraft(draft) {
        state.drafts.set(draft.id, draft);
        return draft;
      },
      async findDraftById(id) {
        return state.drafts.get(id) ?? null;
      },
      async updateDraft(draft) {
        state.drafts.set(draft.id, draft);
        return draft;
      },
    };
    const receiptJobs: ReceiptJobRepository = {
      async create(job) {
        receiptJobsById.set(job.id, job);
        return job;
      },
      async findById(id) {
        const job = receiptJobsById.get(id);
        return job && job.userId === userId ? job : null;
      },
      async claimForProcessing(id, updatedAt) {
        const job = receiptJobsById.get(id);
        if (!job || job.userId !== userId || job.status !== "queued") return null;
        const updated = { ...job, status: "processing" as const, updatedAt };
        receiptJobsById.set(id, updated);
        return updated;
      },
      async updateProgress(
        id,
        stage: ReceiptPipelineStage,
        operator: string,
        updatedAt: string,
      ) {
        const job = receiptJobsById.get(id);
        if (!job || job.userId !== userId) return;
        receiptJobsById.set(id, {
          ...job,
          currentStage: stage,
          currentOperator: operator,
          updatedAt,
        });
      },
      async markSucceeded(id, draftId, completedAt) {
        const job = receiptJobsById.get(id);
        if (!job || job.userId !== userId) return null;
        const updated = {
          ...job,
          status: "succeeded" as const,
          draftId,
          updatedAt: completedAt,
          completedAt,
        };
        receiptJobsById.set(id, updated);
        return updated;
      },
      async markFailed(id, errorCode, errorMessage, completedAt) {
        const job = receiptJobsById.get(id);
        if (!job || job.userId !== userId) return null;
        const updated = {
          ...job,
          status: "failed" as const,
          errorCode,
          errorMessage,
          updatedAt: completedAt,
          completedAt,
        };
        receiptJobsById.set(id, updated);
        return updated;
      },
      async claimStaleJobs() {
        return [];
      },
    };
    const profile: ProfileRepository = {
      async get() {
        return state.profile;
      },
      async save(p) {
        state.profile = p;
        return p;
      },
    };
    const audit: AuditRepository = {
      async append(ev) {
        state.audits.push(ev);
        return ev;
      },
      async listRecent(limit = 50) {
        return state.audits.slice(-limit).reverse();
      },
    };
    const shoppingList: ShoppingListRepository = {
      async create(item) {
        state.shopping.set(item.id, item);
        return item;
      },
      async findById(id) {
        return state.shopping.get(id) ?? null;
      },
      async findPendingByNormalizedName(norm) {
        for (const i of state.shopping.values()) {
          if (i.status === "pending" && i.normalizedName === norm) return i;
        }
        return null;
      },
      async findByLinkedDraftId(draftId) {
        return [...state.shopping.values()].filter(
          (i) => i.linkedDraftId === draftId,
        );
      },
      async list(query?: ListShoppingListQuery) {
        let items = [...state.shopping.values()];
        if (query?.status) items = items.filter((i) => i.status === query.status);
        return items;
      },
      async update(item) {
        state.shopping.set(item.id, item);
        return item;
      },
      async delete(id) {
        return state.shopping.delete(id);
      },
      async deletePurchased() {
        let cnt = 0;
        for (const [id, i] of state.shopping) {
          if (i.status === "purchased") {
            state.shopping.delete(id);
            cnt += 1;
          }
        }
        return cnt;
      },
    };
    const reminderSettings: ReminderSettingsRepository = {
      async get() {
        return state.reminderSettings;
      },
      async save(s) {
        state.reminderSettings = s;
        return s;
      },
      async recordDeliveryOutcome(patch: ReminderDeliveryOutcomePatch) {
        const cur = state.reminderSettings!;
        const updated = { ...cur, ...patch };
        state.reminderSettings = updated;
        return updated;
      },
    };
    const mealLogs: MealLogRepository = {
      async create(log) {
        state.mealLogs.set(log.id, log);
        return log;
      },
      async findById(id) {
        return state.mealLogs.get(id) ?? null;
      },
      async listRecent() {
        return [...state.mealLogs.values()];
      },
      async delete(id) {
        return state.mealLogs.delete(id);
      },
    };
    const conversations: ConversationRepository = {
      async createConversation(c) {
        state.conversations.set(c.id, c);
        return c;
      },
      async findConversationById(id) {
        return state.conversations.get(id) ?? null;
      },
      async listConversations(opts?: ListConversationsQuery) {
        const list = [...state.conversations.values()];
        return opts?.limit !== undefined ? list.slice(0, opts.limit) : list;
      },
      async updateConversation(c) {
        state.conversations.set(c.id, c);
        return c;
      },
      async deleteConversation(id) {
        return state.conversations.delete(id);
      },
      async appendMessage(m) {
        state.messages.push(m);
        return m;
      },
      async listMessages(conversationId) {
        return state.messages.filter((m) => m.conversationId === conversationId);
      },
      async listMessagesAfter(conversationId, afterId) {
        const list = state.messages.filter(
          (m) => m.conversationId === conversationId,
        );
        if (!afterId) return list;
        const idx = list.findIndex((m) => m.id === afterId);
        return idx >= 0 ? list.slice(idx + 1) : list;
      },
      async getWorkingContext(conversationId) {
        return state.workingContexts.get(conversationId) ?? null;
      },
      async saveWorkingContext(wc) {
        state.workingContexts.set(wc.conversationId, wc);
        return wc;
      },
      async getLatestContextSummary(conversationId) {
        const matched = state.summaries.filter(
          (s) => s.conversationId === conversationId,
        );
        return matched.at(-1) ?? null;
      },
      async saveContextSummary(summary) {
        state.summaries.push(summary);
        return { saved: true, summary };
      },
    };
    const pendingActions: PendingActionRepository = {
      async create(a) {
        state.pendingActions.set(a.id, a);
        return a;
      },
      async findById(id) {
        return state.pendingActions.get(id) ?? null;
      },
      async listByConversation(convId, status?: PendingActionStatus) {
        return [...state.pendingActions.values()].filter(
          (a) =>
            a.conversationId === convId && (!status || a.status === status),
        );
      },
      async update(a) {
        state.pendingActions.set(a.id, a);
        return a;
      },
    };
    const webhookSecrets: WebhookSecretStore = {
      async getWebhookSecrets() {
        return state.webhookSecrets;
      },
      async saveWebhookSecrets(secrets) {
        state.webhookSecrets = secrets;
      },
    };

    return {
      userId,
      tx: txManager,
      inventory,
      drafts,
      receiptJobs,
      profile,
      audit,
      shoppingList,
      reminderSettings,
      mealLogs,
      conversations,
      pendingActions,
      webhookSecrets,
    };
  };

  const sessionCache: SessionCache = {
    async get(tokenHash) {
      if (infra.failSessionCache) {
        throw new Error("Simulated Redis session cache read error");
      }
      return sessionCacheEntries.get(tokenHash) ?? null;
    },
    async set(tokenHash, entry) {
      if (infra.failSessionCache) {
        throw new Error("Simulated Redis session cache write error");
      }
      sessionCacheEntries.set(tokenHash, entry);
      let set = userSessionHashes.get(entry.user.id);
      if (!set) {
        set = new Set();
        userSessionHashes.set(entry.user.id, set);
      }
      set.add(tokenHash);
    },
    async delete(tokenHash, userId) {
      if (infra.failSessionCache) {
        throw new Error("Simulated Redis session cache delete error");
      }
      sessionCacheEntries.delete(tokenHash);
      if (userId) {
        userSessionHashes.get(userId)?.delete(tokenHash);
      }
    },
    async deleteAllForUser(userId) {
      if (infra.failSessionCache) {
        throw new Error("Simulated Redis session cache batch delete error");
      }
      const hashes = userSessionHashes.get(userId);
      if (hashes) {
        for (const h of hashes) {
          sessionCacheEntries.delete(h);
        }
        userSessionHashes.delete(userId);
      }
    },
  };

  const emailKey = (purpose: EmailVerificationPurpose, email: string) =>
    `${purpose}:${email.toLowerCase()}`;

  const emailVerificationStore: EmailVerificationStore = {
    async acquireCooldown(purpose, normalizedEmail, ttlSeconds) {
      const key = emailKey(purpose, normalizedEmail);
      const exp = emailCooldowns.get(key);
      if (exp !== undefined && exp > Date.now()) return false;
      emailCooldowns.set(key, Date.now() + ttlSeconds * 1000);
      return true;
    },
    async releaseCooldown(purpose, normalizedEmail) {
      emailCooldowns.delete(emailKey(purpose, normalizedEmail));
    },
    async saveChallenge(purpose, normalizedEmail, codeHash, ttlSeconds, maxAttempts) {
      emailChallenges.set(emailKey(purpose, normalizedEmail), {
        codeHash,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
        attempts: 0,
        maxAttempts,
      });
    },
    async verifyAndConsume(purpose, normalizedEmail, codeHash): Promise<VerifyEmailCodeResult> {
      const key = emailKey(purpose, normalizedEmail);
      const entry = emailChallenges.get(key);
      if (!entry || entry.expiresAtMs <= Date.now()) {
        emailChallenges.delete(key);
        return { status: "not_found" };
      }
      if (entry.codeHash === codeHash) {
        emailChallenges.delete(key);
        return { status: "verified" };
      }
      entry.attempts += 1;
      if (entry.attempts >= entry.maxAttempts) {
        emailChallenges.delete(key);
        return { status: "locked" };
      }
      return { status: "invalid", remainingAttempts: entry.maxAttempts - entry.attempts };
    },
  };

  const emailSender: EmailSender = {
    providerName: "test-capture",
    async send(message) {
      if (infra.failNextEmailSend) {
        infra.failNextEmailSend = false;
        throw new Error("Simulated email send error");
      }
      sentEmails.push(message);
    },
  };

  const infra: InMemoryServerInfra = {
    options: {},
    objects,
    publishedKafka,
    publishedPubSub,
    kvStore,
    setStore,
    runEvents,
    sessionCacheEntries,
    sentEmails,
    failNextEmailSend: false,
    sessionDbLookups: 0,
    failSessionCache: false,
    failNextKafkaPublish: false,
    pgHealthy: true,
    redisHealthy: true,
    kafkaHealthy: true,
    s3Healthy: true,
    gatewayReady: true,
    emitPubSubMessage,
    async appendRunEventAndPublish(runId, payload) {
      const list = runEvents.get(runId) ?? [];
      list.push(payload);
      runEvents.set(runId, list);
      await pubSub.publish(`conv:events:${runId}`, payload);
    },
    setReceiptJobDirect(job) {
      receiptJobsById.set(job.id, job);
    },
    seedIntakeDraft(userId, draft) {
      getTenantState(userId).drafts.set(draft.id, draft);
    },
    seedPendingAction(userId, conversation, action) {
      const st = getTenantState(userId);
      st.conversations.set(conversation.id, conversation);
      st.pendingActions.set(action.id, action);
    },
  };

  infra.options = {
    txManager,
    controlRepo,
    creditRepo,
    tenantReposFactory,
    objectStorage,
    eventBus,
    rateLimiter,
    idempotencyStore,
    sessionCache,
    emailVerificationRequired: false,
    emailVerificationStore,
    emailSender,
    pubSub,
    conversationRunStore,
    gatewayClient: {
      checkReady: async () => ({
        ok: infra.gatewayReady,
        status: infra.gatewayReady ? "ready" : "not_ready",
      }),
    },
    secretsMasterKey: TEST_MASTER_KEY,
    allowInsecureWebhookLocalForTest: true,
    checkPostgres: async () => infra.pgHealthy,
    checkRedis: async () => infra.redisHealthy,
    checkKafka: async () => infra.kafkaHealthy,
    checkS3: async () => infra.s3Healthy,
    ...overrides,
  };

  return infra;
}
