import fs from "node:fs";
import path from "node:path";
import {
  AgentService,
  AppError,
  ContextCompactor,
  ConversationService,
  DeterministicFallbackSummarizer,
  IntakeService,
  InventoryService,
  MealLogService,
  PendingActionService,
  ProfileService,
  ProviderSettingsService,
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
} from "@agent-meal/core";
import {
  FileSecretStore,
  LocalImageStore,
  PiAgentRuntime,
  PiVisionIntakeProvider,
  SqliteAuditRepository,
  SqliteConversationRepository,
  SqliteDatabase,
  SqliteIntakeDraftRepository,
  SqliteInventoryRepository,
  SqliteMealLogRepository,
  SqlitePendingActionRepository,
  SqliteProfileRepository,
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
  readonly profileService: ProfileService;
  readonly mealLogService: MealLogService;
  readonly intakeService: IntakeService;
  readonly personalProviderSettingsService: ProviderSettingsService;
  readonly conversationService: ConversationService;
  readonly pendingActionService: PendingActionService;
  readonly agentService: AgentService;
  hasPersonalApiKey: () => boolean;
  lastAccessedAt: number;
  close: () => void;
}

export interface TenantRuntimePoolOptions {
  dataDir: string;
  sharedSecretStore: FileSecretStore;
  maxActiveTenants?: number;
  idleTimeoutMs?: number;
  visionProvider?: VisionIntakeProvider;
  agentRuntime?: AgentRuntime;
  piStreamFn?: PiAgentRuntimeOptions["streamFn"];
  contextSummarizer?: ContextSummarizer;
  compactionConfig?: Partial<CompactionConfig>;
  clock: Clock;
  ids: IdGenerator;
}

export class TenantRuntimePool {
  private readonly cache = new Map<string, TenantRuntime>();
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

  get(userId: string): TenantRuntime {
    assertSafeUserId(userId);
    const nowMs = this.options.clock.now().getTime();
    this.evictIdle(nowMs);

    const existing = this.cache.get(userId);
    if (existing) {
      // Refresh LRU position
      this.cache.delete(userId);
      existing.lastAccessedAt = nowMs;
      this.cache.set(userId, existing);
      return existing;
    }

    if (this.cache.size >= this.maxActiveTenants) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) {
        this.evict(oldestKey);
      }
    }

    const runtime = this.createRuntime(userId, nowMs);
    this.cache.set(userId, runtime);
    return runtime;
  }

  evict(userId: string): void {
    const existing = this.cache.get(userId);
    if (!existing) return;
    this.cache.delete(userId);
    existing.close();
  }

  evictIdle(nowMs: number = this.options.clock.now().getTime()): void {
    for (const [uid, runtime] of this.cache) {
      if (nowMs - runtime.lastAccessedAt > this.idleTimeoutMs) {
        this.cache.delete(uid);
        runtime.close();
      }
    }
  }

  closeAll(): void {
    for (const runtime of this.cache.values()) {
      runtime.close();
    }
    this.cache.clear();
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
      new PiVisionIntakeProvider(effectiveSecretStore);

    const inventoryService = new InventoryService(
      inventoryRepo,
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
    );
    const compactor = new ContextCompactor(
      conversationRepo,
      auditRepo,
      this.options.contextSummarizer ?? new DeterministicFallbackSummarizer(),
      clock,
      ids,
      this.options.compactionConfig,
    );
    const agentRuntime: AgentRuntime =
      this.options.agentRuntime ??
      new PiAgentRuntime({
        secretStore: effectiveSecretStore,
        streamFn: this.options.piStreamFn,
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
    );

    return {
      userId,
      tenantDir,
      dbPath,
      sqlite,
      auditRepo,
      inventoryService,
      profileService,
      mealLogService,
      intakeService,
      personalProviderSettingsService,
      conversationService,
      pendingActionService,
      agentService,
      hasPersonalApiKey: () => effectiveSecretStore.hasPersonalApiKey(),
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
