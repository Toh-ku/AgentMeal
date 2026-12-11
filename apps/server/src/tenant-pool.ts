import fs from "node:fs";
import path from "node:path";
import {
  AgentService,
  AppError,
  ContextCompactor,
  ConversationService,
  DeterministicFallbackSummarizer,
  FallbackContextSummarizer,
  IntakeService,
  InventoryService,
  MealLogService,
  PendingActionService,
  ProfileService,
  ProviderSettingsService,
  ReminderService,
  ShoppingListService,
  type AgentRuntime,
  type AuditRepository,
  type Clock,
  type CompactionConfig,
  type ContextSummarizer,
  type IdGenerator,
  type SecretStore,
  type StoredProviderSettings,
  type TenantStorageInspector,
  type VisionIntakeProvider,
  type WebhookSender,
} from "@agent-meal/core";
import {
  FileSecretStore,
  HttpWebhookSender,
  LocalImageStore,
  PiAgentRuntime,
  PiContextSummarizer,
  PiVisionIntakeProvider,
  SqliteAuditRepository,
  SqliteConversationRepository,
  SqliteDatabase,
  SqliteIntakeDraftRepository,
  SqliteInventoryRepository,
  SqliteMealLogRepository,
  SqlitePendingActionRepository,
  SqliteProfileRepository,
  SqliteReminderSettingsRepository,
  SqliteShoppingListRepository,
  type PiAgentRuntimeOptions,
} from "@agent-meal/adapters";

export const SAFE_USER_ID_REGEX = /^usr_[a-f0-9]{16}$/;
export const DEFAULT_MAX_ACTIVE_TENANTS = 20;
export const DEFAULT_TENANT_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes

export function assertSafeUserId(userId: string): void {
  if (!SAFE_USER_ID_REGEX.test(userId)) {
    throw new AppError({
      code: "PATH_TRAVERSAL_BLOCKED",
      message: "非法的用户标识格式。",
      statusCode: 403,
    });
  }
}

export function resolveTenantDir(dataDir: string, userId: string): string {
  assertSafeUserId(userId);
  const usersRoot = path.resolve(dataDir, "users");
  const candidate = path.resolve(usersRoot, userId);
  if (!candidate.startsWith(`${usersRoot}${path.sep}`)) {
    throw new AppError({
      code: "PATH_TRAVERSAL_BLOCKED",
      message: "非法的租户目录路径。",
      statusCode: 403,
    });
  }
  return candidate;
}

/**
 * Resolves model credentials with personal BYOK precedence and admin shared fallback.
 * Writes are strictly isolated to the user's personal secrets.json.
 */
class EffectiveSecretStore implements SecretStore {
  constructor(
    private readonly personalStore: FileSecretStore,
    private readonly sharedStore: FileSecretStore,
  ) {}

  hasPersonalApiKey(): boolean {
    const personal = this.personalStore.getProviderSettings();
    return Boolean(personal?.apiKey && personal.apiKey.trim().length > 0);
  }

  getProviderSettings(): StoredProviderSettings | null {
    const personal = this.personalStore.getProviderSettings();
    if (personal?.apiKey && personal.apiKey.trim().length > 0) {
      return personal;
    }
    return this.sharedStore.getProviderSettings();
  }

  saveProviderSettings(settings: StoredProviderSettings): void {
    this.personalStore.saveProviderSettings(settings);
  }
}

export interface TenantRuntime {
  readonly userId: string;
  readonly tenantDir: string;
  readonly dbPath: string;
  readonly sqlite: SqliteDatabase;
  readonly auditRepo: AuditRepository;
  readonly inventoryService: InventoryService;
  readonly shoppingListService: ShoppingListService;
  readonly reminderService: ReminderService;
  readonly profileService: ProfileService;
  readonly mealLogService: MealLogService;
  readonly intakeService: IntakeService;
  readonly personalProviderSettingsService: ProviderSettingsService;
  readonly conversationService: ConversationService;
  readonly pendingActionService: PendingActionService;
  readonly agentService: AgentService;
  hasPersonalApiKey: () => boolean;
  hasEffectiveApiKey: () => boolean;
  lastAccessedAt: number;
  close: () => void;
}

export interface TenantLease {
  readonly tenant: TenantRuntime;
  release: () => void;
}

interface PoolEntry {
  runtime: TenantRuntime;
  inFlight: number;
  pendingClose: boolean;
  closed: boolean;
}

export interface TenantRuntimePoolOptions {
  dataDir: string;
  sharedSecretStore: FileSecretStore;
  maxActiveTenants?: number;
  idleTimeoutMs?: number;
  visionProvider?: VisionIntakeProvider;
  agentRuntime?: AgentRuntime;
  piStreamFn?: PiAgentRuntimeOptions["streamFn"];
  summarizerStreamFn?: PiAgentRuntimeOptions["streamFn"];
  chatTimeoutMs?: number;
  visionTimeoutMs?: number;
  summarizerTimeoutMs?: number;
  contextSummarizer?: ContextSummarizer;
  compactionConfig?: Partial<CompactionConfig>;
  webhookSender?: WebhookSender;
  clock: Clock;
  ids: IdGenerator;
}

export class TenantRuntimePool {
  private readonly cache = new Map<string, PoolEntry>();
  private readonly detached = new Set<PoolEntry>();
  private readonly idleWaiters: Array<() => void> = [];
  private readonly maxActiveTenants: number;
  private readonly idleTimeoutMs: number;

  constructor(private readonly options: TenantRuntimePoolOptions) {
    this.maxActiveTenants = Math.max(
      1,
      options.maxActiveTenants ?? DEFAULT_MAX_ACTIVE_TENANTS,
    );
    this.idleTimeoutMs = Math.max(
      1_000,
      options.idleTimeoutMs ?? DEFAULT_TENANT_IDLE_TIMEOUT_MS,
    );
  }

  get activeCount(): number {
    return this.cache.size;
  }

  get detachedCount(): number {
    return this.detached.size;
  }

  getInFlightCount(): number {
    let total = 0;
    for (const entry of this.cache.values()) {
      total += entry.inFlight;
    }
    for (const entry of this.detached) {
      total += entry.inFlight;
    }
    return total;
  }

  private getOrCreateEntry(userId: string): PoolEntry {
    assertSafeUserId(userId);
    const nowMs = this.options.clock.now().getTime();
    this.evictIdle(nowMs);

    const existing = this.cache.get(userId);
    if (existing) {
      // Refresh LRU position
      this.cache.delete(userId);
      existing.runtime.lastAccessedAt = nowMs;
      this.cache.set(userId, existing);
      return existing;
    }

    if (this.cache.size >= this.maxActiveTenants) {
      this.evictOldestIdle();
    }

    const entry: PoolEntry = {
      runtime: this.createRuntime(userId, nowMs),
      inFlight: 0,
      pendingClose: false,
      closed: false,
    };
    this.cache.set(userId, entry);
    return entry;
  }

  get(userId: string): TenantRuntime {
    return this.getOrCreateEntry(userId).runtime;
  }

  acquire(userId: string): TenantLease {
    const entry = this.getOrCreateEntry(userId);
    entry.inFlight += 1;
    let released = false;

    return {
      tenant: entry.runtime,
      release: () => {
        if (released) return;
        released = true;
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        entry.runtime.lastAccessedAt = this.options.clock.now().getTime();

        if (entry.inFlight === 0) {
          if (entry.pendingClose) {
            this.detached.delete(entry);
            this.closeEntryOnce(entry);
          } else if (this.cache.size > this.maxActiveTenants) {
            this.evictOldestIdle();
          }
        }

        this.notifyIdleIfZero();
      },
    };
  }

  async withTenant<T>(
    userId: string,
    fn: (tenant: TenantRuntime) => Promise<T> | T,
  ): Promise<T> {
    const lease = this.acquire(userId);
    try {
      return await fn(lease.tenant);
    } finally {
      lease.release();
    }
  }

  evict(userId: string): boolean {
    const existing = this.cache.get(userId);
    if (!existing) return false;
    this.cache.delete(userId);
    if (existing.inFlight > 0) {
      existing.pendingClose = true;
      this.detached.add(existing);
      return true;
    }
    this.closeEntryOnce(existing);
    return true;
  }

  evictIdle(nowMs: number = this.options.clock.now().getTime()): number {
    let evicted = 0;
    for (const [uid, entry] of this.cache) {
      if (
        entry.inFlight === 0 &&
        nowMs - entry.runtime.lastAccessedAt > this.idleTimeoutMs
      ) {
        this.cache.delete(uid);
        this.closeEntryOnce(entry);
        evicted += 1;
      }
    }
    return evicted;
  }

  waitForIdle(timeoutMs: number): Promise<boolean> {
    if (this.getInFlightCount() === 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const onIdle = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const idx = this.idleWaiters.indexOf(onIdle);
        if (idx >= 0) {
          this.idleWaiters.splice(idx, 1);
        }
        resolve(this.getInFlightCount() === 0);
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      this.idleWaiters.push(onIdle);
    });
  }

  closeAll(): void {
    for (const entry of this.cache.values()) {
      this.closeEntryOnce(entry);
    }
    this.cache.clear();
    for (const entry of this.detached) {
      this.closeEntryOnce(entry);
    }
    this.detached.clear();
    while (this.idleWaiters.length > 0) {
      const waiter = this.idleWaiters.shift();
      waiter?.();
    }
  }

  private evictOldestIdle(): boolean {
    for (const [uid, entry] of this.cache) {
      if (entry.inFlight === 0) {
        this.cache.delete(uid);
        this.closeEntryOnce(entry);
        return true;
      }
    }
    return false;
  }

  private closeEntryOnce(entry: PoolEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    entry.runtime.close();
  }

  private notifyIdleIfZero(): void {
    if (this.getInFlightCount() !== 0) return;
    while (this.idleWaiters.length > 0) {
      const waiter = this.idleWaiters.shift();
      waiter?.();
    }
  }

  private createRuntime(userId: string, nowMs: number): TenantRuntime {
    const tenantDir = resolveTenantDir(this.options.dataDir, userId);
    const dbPath = path.resolve(tenantDir, "agentmeal.db");
    const sqlite = new SqliteDatabase(dbPath);
    const inventoryRepo = new SqliteInventoryRepository(sqlite);
    const draftRepo = new SqliteIntakeDraftRepository(sqlite);
    const profileRepo = new SqliteProfileRepository(sqlite);
    const mealLogRepo = new SqliteMealLogRepository(sqlite);
    const conversationRepo = new SqliteConversationRepository(sqlite);
    const pendingActionRepo = new SqlitePendingActionRepository(sqlite);
    const shoppingListRepo = new SqliteShoppingListRepository(sqlite);
    const reminderRepo = new SqliteReminderSettingsRepository(sqlite);
    const auditRepo = new SqliteAuditRepository(sqlite);
    const imageStore = new LocalImageStore(tenantDir);

    const personalSecretStore = new FileSecretStore(tenantDir, {
      allowEnvFallback: false,
    });
    const effectiveSecretStore = new EffectiveSecretStore(
      personalSecretStore,
      this.options.sharedSecretStore,
    );

    const { clock, ids } = this.options;
    const visionProvider =
      this.options.visionProvider ??
      new PiVisionIntakeProvider(effectiveSecretStore, {
        visionTimeoutMs: this.options.visionTimeoutMs,
      });

    const inventoryService = new InventoryService(
      inventoryRepo,
      auditRepo,
      clock,
      ids,
    );
    const shoppingListService = new ShoppingListService(
      shoppingListRepo,
      auditRepo,
      clock,
      ids,
    );
    const webhookSender: WebhookSender =
      this.options.webhookSender ?? new HttpWebhookSender();
    const reminderService = new ReminderService(
      reminderRepo,
      personalSecretStore,
      inventoryService,
      webhookSender,
      auditRepo,
      clock,
      ids,
    );
    const profileService = new ProfileService(
      profileRepo,
      auditRepo,
      clock,
      ids,
    );
    const mealLogService = new MealLogService(
      mealLogRepo,
      auditRepo,
      clock,
      ids,
    );
    const intakeService = new IntakeService(
      draftRepo,
      inventoryRepo,
      auditRepo,
      sqlite,
      imageStore,
      visionProvider,
      clock,
      ids,
      shoppingListService,
    );
    const personalProviderSettingsService = new ProviderSettingsService(
      personalSecretStore,
      auditRepo,
      clock,
      ids,
    );
    const conversationService = new ConversationService(
      conversationRepo,
      pendingActionRepo,
      sqlite,
      clock,
      ids,
    );
    const pendingActionService = new PendingActionService(
      pendingActionRepo,
      inventoryRepo,
      inventoryService,
      mealLogService,
      profileService,
      conversationService,
      auditRepo,
      sqlite,
      clock,
      ids,
      shoppingListService,
    );
    const fallbackSummarizer = new DeterministicFallbackSummarizer();
    const effectiveSummarizer: ContextSummarizer =
      this.options.contextSummarizer ??
      (this.options.summarizerStreamFn || !this.options.piStreamFn
        ? new FallbackContextSummarizer(
            new PiContextSummarizer(effectiveSecretStore, {
              streamFn: this.options.summarizerStreamFn,
              timeoutMs: this.options.summarizerTimeoutMs,
            }),
            fallbackSummarizer,
          )
        : fallbackSummarizer);
    const compactor = new ContextCompactor(
      conversationRepo,
      auditRepo,
      effectiveSummarizer,
      clock,
      ids,
      this.options.compactionConfig,
    );
    const agentRuntime: AgentRuntime =
      this.options.agentRuntime ??
      new PiAgentRuntime({
        secretStore: effectiveSecretStore,
        streamFn: this.options.piStreamFn,
        chatTimeoutMs: this.options.chatTimeoutMs,
        audit: auditRepo,
        clock,
        ids,
      });
    const agentService = new AgentService(
      agentRuntime,
      conversationRepo,
      conversationService,
      inventoryService,
      mealLogService,
      profileService,
      pendingActionService,
      compactor,
      auditRepo,
      clock,
      ids,
      shoppingListService,
    );

    return {
      userId,
      tenantDir,
      dbPath,
      sqlite,
      auditRepo,
      inventoryService,
      shoppingListService,
      reminderService,
      profileService,
      mealLogService,
      intakeService,
      personalProviderSettingsService,
      conversationService,
      pendingActionService,
      agentService,
      hasPersonalApiKey: () => effectiveSecretStore.hasPersonalApiKey(),
      hasEffectiveApiKey: () => {
        const eff = effectiveSecretStore.getProviderSettings();
        return Boolean(
          (eff?.apiKey && eff.apiKey.trim().length > 0) ||
            (eff?.visionApiKey && eff.visionApiKey.trim().length > 0),
        );
      },
      lastAccessedAt: nowMs,
      close: () => sqlite.close(),
    };
  }
}

export class FilesystemTenantStorageInspector implements TenantStorageInspector {
  constructor(private readonly dataDir: string) {}

  inspectUser(userId: string): {
    storageBytes: number;
    hasPersonalApiKey: boolean;
  } {
    const tenantDir = resolveTenantDir(this.dataDir, userId);
    const storageBytes = computeDirBytes(tenantDir);
    const personalStore = new FileSecretStore(tenantDir, {
      allowEnvFallback: false,
    });
    const stored = personalStore.getProviderSettings();
    return {
      storageBytes,
      hasPersonalApiKey: Boolean(stored?.apiKey && stored.apiKey.trim().length > 0),
    };
  }
}

function computeDirBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += computeDirBytes(full);
    } else if (entry.isFile()) {
      total += fs.statSync(full).size;
    }
  }
  return total;
}
