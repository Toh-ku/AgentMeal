import path from "node:path";
import {
  AgentService,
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
  assertSafeUserId,
  createTenantRepositories,
  FileSecretStore,
  HttpWebhookSender,
  LocalImageStore,
  PiAgentRuntime,
  PiContextSummarizer,
  PiVisionIntakeProvider,
  SAFE_USER_ID_REGEX,
  type PiAgentRuntimeOptions,
  type SqliteDatabase,
} from "@agent-meal/adapters";

export { SAFE_USER_ID_REGEX, assertSafeUserId };

/**
 * Transitional per-user flat secret store path (`<DATA_DIR>/secrets/<userId>.json`)
 * used in Plan 013 so zero `<DATA_DIR>/users/<userId>/` directories are created
 * prior to Plan 014's encrypted DB secret tables (ADR 0022).
 */
export function createPersonalSecretStore(
  dataDir: string,
  userId: string,
): FileSecretStore {
  assertSafeUserId(userId);
  return new FileSecretStore(path.resolve(dataDir, "secrets"), {
    fileName: `${userId}.json`,
    allowEnvFallback: false,
  });
}

/**
 * Resolves model credentials with personal BYOK precedence and admin shared fallback.
 * Writes are strictly isolated to the user's personal secret store.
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

export interface TenantScope {
  readonly userId: string;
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
}

export interface TenantScopeLease {
  readonly tenant: TenantScope;
  release: () => void;
}

export interface TenantScopeManagerOptions {
  dataDir: string;
  sqlite: SqliteDatabase;
  sharedSecretStore: FileSecretStore;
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

/**
 * Lightweight per-request tenant scope factory over the unified single SQLite
 * database and flat receipt image store (ADR 0021). Replaces TenantRuntimePool.
 */
export class TenantScopeManager {
  private readonly imageStore: LocalImageStore;
  private readonly activeConversations = new Set<string>();
  private readonly idleWaiters: Array<() => void> = [];
  private inFlightRequests = 0;

  constructor(private readonly options: TenantScopeManagerOptions) {
    this.imageStore = new LocalImageStore(options.dataDir);
  }

  getInFlightCount(): number {
    return this.inFlightRequests;
  }

  createScope(userId: string): TenantScope {
    assertSafeUserId(userId);
    const { sqlite, clock, ids } = this.options;
    const repos = createTenantRepositories(sqlite, userId);

    const personalSecretStore = createPersonalSecretStore(
      this.options.dataDir,
      userId,
    );
    const effectiveSecretStore = new EffectiveSecretStore(
      personalSecretStore,
      this.options.sharedSecretStore,
    );

    const visionProvider =
      this.options.visionProvider ??
      new PiVisionIntakeProvider(effectiveSecretStore, {
        visionTimeoutMs: this.options.visionTimeoutMs,
      });

    const inventoryService = new InventoryService(
      repos.inventory,
      repos.audit,
      clock,
      ids,
      sqlite,
    );
    const shoppingListService = new ShoppingListService(
      repos.shoppingList,
      repos.audit,
      clock,
      ids,
      sqlite,
    );
    const webhookSender: WebhookSender =
      this.options.webhookSender ?? new HttpWebhookSender();
    const reminderService = new ReminderService(
      repos.reminderSettings,
      personalSecretStore,
      inventoryService,
      webhookSender,
      repos.audit,
      clock,
      ids,
      sqlite,
    );
    const profileService = new ProfileService(
      repos.profile,
      repos.audit,
      clock,
      ids,
      sqlite,
    );
    const mealLogService = new MealLogService(
      repos.mealLogs,
      repos.audit,
      clock,
      ids,
      sqlite,
    );
    const intakeService = new IntakeService(
      repos.drafts,
      repos.inventory,
      repos.audit,
      sqlite,
      this.imageStore,
      visionProvider,
      clock,
      ids,
      shoppingListService,
    );
    const personalProviderSettingsService = new ProviderSettingsService(
      personalSecretStore,
      repos.audit,
      clock,
      ids,
    );
    const conversationService = new ConversationService(
      repos.conversations,
      repos.pendingActions,
      sqlite,
      clock,
      ids,
    );
    const pendingActionService = new PendingActionService(
      repos.pendingActions,
      repos.inventory,
      inventoryService,
      mealLogService,
      profileService,
      conversationService,
      repos.audit,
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
      repos.conversations,
      repos.audit,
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
        audit: repos.audit,
        clock,
        ids,
      });
    const agentService = new AgentService(
      agentRuntime,
      repos.conversations,
      conversationService,
      inventoryService,
      mealLogService,
      profileService,
      pendingActionService,
      compactor,
      repos.audit,
      clock,
      ids,
      shoppingListService,
      {
        activeConversations: this.activeConversations,
        keyPrefix: userId,
      },
    );

    return {
      userId,
      dbPath: sqlite.dbPath,
      sqlite,
      auditRepo: repos.audit,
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
    };
  }

  acquire(userId: string): TenantScopeLease {
    const tenant = this.createScope(userId);
    this.inFlightRequests += 1;
    let released = false;

    return {
      tenant,
      release: () => {
        if (released) return;
        released = true;
        this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
        this.notifyIdleIfZero();
      },
    };
  }

  async withTenant<T>(
    userId: string,
    fn: (tenant: TenantScope) => Promise<T> | T,
  ): Promise<T> {
    const lease = this.acquire(userId);
    try {
      return await fn(lease.tenant);
    } finally {
      lease.release();
    }
  }

  waitForIdle(timeoutMs: number): Promise<boolean> {
    if (this.inFlightRequests === 0) {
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
        resolve(this.inFlightRequests === 0);
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      this.idleWaiters.push(onIdle);
    });
  }

  releaseAllWaiters(): void {
    while (this.idleWaiters.length > 0) {
      const waiter = this.idleWaiters.shift();
      waiter?.();
    }
  }

  private notifyIdleIfZero(): void {
    if (this.inFlightRequests !== 0) return;
    this.releaseAllWaiters();
  }
}

export class SqliteTenantStorageInspector implements TenantStorageInspector {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly dataDir: string,
  ) {}

  inspectUser(userId: string): {
    storageBytes: number;
    hasPersonalApiKey: boolean;
  } {
    assertSafeUserId(userId);
    const row = this.sqlite
      .prepareCached(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM receipt_images
         WHERE user_id = ? AND purged_at IS NULL`,
      )
      .get(userId) as { total_bytes: number } | undefined;
    const storageBytes = Number(row?.total_bytes ?? 0);

    const personalStore = createPersonalSecretStore(this.dataDir, userId);
    const stored = personalStore.getProviderSettings();
    return {
      storageBytes,
      hasPersonalApiKey: Boolean(
        stored?.apiKey && stored.apiKey.trim().length > 0,
      ),
    };
  }
}
