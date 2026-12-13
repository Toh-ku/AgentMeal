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
  ReminderService,
  ShoppingListService,
  type AgentRuntime,
  type AuditRepository,
  type Clock,
  type CompactionConfig,
  type ContextSummarizer,
  type IdGenerator,
  type SecretStore,
  type TenantStorageInspector,
  type VisionIntakeProvider,
  type WebhookSecretStore,
  type WebhookSender,
} from "@agent-meal/core";
import {
  assertSafeUserId,
  createTenantRepositories,
  HttpWebhookSender,
  LocalImageStore,
  PiAgentRuntime,
  PiContextSummarizer,
  PiVisionIntakeProvider,
  SAFE_USER_ID_REGEX,
  SqliteAuditRepository,
  SqliteInventoryRepository,
  SqliteReminderSettingsRepository,
  StoredWebhookGateway,
  type PiAgentRuntimeOptions,
  type SqliteDatabase,
} from "@agent-meal/adapters";

export { SAFE_USER_ID_REGEX, assertSafeUserId };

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
  readonly conversationService: ConversationService;
  readonly pendingActionService: PendingActionService;
  readonly agentService: AgentService;
  hasSharedApiKey: () => boolean;
}

export interface TenantScopeLease {
  readonly tenant: TenantScope;
  release: () => void;
}

export interface TenantScopeManagerOptions {
  dataDir: string;
  sqlite: SqliteDatabase;
  sharedSecretStore: SecretStore;
  createWebhookSecretStore: (userId: string) => WebhookSecretStore;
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
  maxUserReceiptBytes?: number;
  clock: Clock;
  ids: IdGenerator;
}

/**
 * Lightweight per-request tenant scope factory over the unified single SQLite
 * database and flat receipt image store (ADR 0021 & ADR 0025).
 * All tenants uniformly use the admin-configured shared model provider.
 */
export class TenantScopeManager {
  private readonly imageStore: LocalImageStore;
  private readonly webhookSender: WebhookSender;
  private readonly activeConversations = new Set<string>();
  private readonly idleWaiters: Array<() => void> = [];
  private inFlightRequests = 0;

  constructor(private readonly options: TenantScopeManagerOptions) {
    this.imageStore = new LocalImageStore(options.dataDir);
    this.webhookSender = options.webhookSender ?? new HttpWebhookSender();
  }

  getInFlightCount(): number {
    return this.inFlightRequests;
  }

  getImageStore(): LocalImageStore {
    return this.imageStore;
  }

  createReminderService(userId: string): ReminderService {
    assertSafeUserId(userId);
    const { sqlite, clock, ids } = this.options;
    const auditRepo = new SqliteAuditRepository(sqlite, userId);
    const inventoryRepo = new SqliteInventoryRepository(sqlite, userId);
    const reminderRepo = new SqliteReminderSettingsRepository(sqlite, userId);
    const inventoryService = new InventoryService(
      inventoryRepo,
      auditRepo,
      clock,
      ids,
      sqlite,
    );
    const webhookGateway = new StoredWebhookGateway(
      this.options.createWebhookSecretStore(userId),
      this.webhookSender,
    );
    return new ReminderService(
      reminderRepo,
      webhookGateway,
      inventoryService,
      auditRepo,
      clock,
      ids,
      sqlite,
    );
  }

  async withReminderService<T>(
    userId: string,
    fn: (reminderService: ReminderService) => Promise<T> | T,
  ): Promise<T> {
    const reminderService = this.createReminderService(userId);
    this.inFlightRequests += 1;
    try {
      return await fn(reminderService);
    } finally {
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
      this.notifyIdleIfZero();
    }
  }

  createScope(userId: string): TenantScope {
    assertSafeUserId(userId);
    const { sqlite, clock, ids, sharedSecretStore } = this.options;
    const repos = createTenantRepositories(sqlite, userId);

    const webhookSecretStore = this.options.createWebhookSecretStore(userId);

    const visionProvider =
      this.options.visionProvider ??
      new PiVisionIntakeProvider(sharedSecretStore, {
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
    const webhookGateway = new StoredWebhookGateway(
      webhookSecretStore,
      this.webhookSender,
    );
    const reminderService = new ReminderService(
      repos.reminderSettings,
      webhookGateway,
      inventoryService,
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
      { maxUserReceiptBytes: this.options.maxUserReceiptBytes },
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
            new PiContextSummarizer(sharedSecretStore, {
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
        secretStore: sharedSecretStore,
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
      conversationService,
      pendingActionService,
      agentService,
      hasSharedApiKey: () => {
        const eff = sharedSecretStore.getProviderSettings();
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
  constructor(private readonly sqlite: SqliteDatabase) {}

  inspectUser(userId: string): { storageBytes: number } {
    assertSafeUserId(userId);
    const row = this.sqlite
      .prepareCached(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM receipt_images
         WHERE user_id = ? AND purged_at IS NULL`,
      )
      .get(userId) as { total_bytes: number } | undefined;
    return {
      storageBytes: Number(row?.total_bytes ?? 0),
    };
  }
}
