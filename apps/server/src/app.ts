import crypto from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ZodError } from "zod";
import {
  PROTOCOL_VERSION,
  type UserAccount,
} from "@agent-meal/protocol";
import {
  AdminService,
  AppError,
  AuthService,
  ConversationService,
  CreditService,
  DEFAULT_MAX_USER_RECEIPT_BYTES,
  IntakeService,
  InventoryService,
  MealLogService,
  PendingActionService,
  ProfileService,
  ReminderService,
  ShoppingListService,
  StdoutJsonLogSink,
  getTraceContext,
  redact,
  type AuditRepository,
  type Clock,
  type ControlRepository,
  type ConversationRepository,
  type CreditRepository,
  type DistributedLock,
  type EmailSender,
  type EmailVerificationStore,
  type EventBus,
  type IdGenerator,
  type IdempotencyStore,
  type IntakeDraftRepository,
  type InventoryRepository,
  type LlmUsageLedgerRepository,
  type LogSink,
  type MealLogRepository,
  type ObjectStorage,
  type OutboxRepository,
  type PendingActionRepository,
  type ProfileRepository,
  type RateLimiter,
  type ReceiptJobRepository,
  type ReminderSettingsRepository,
  type SessionCache,
  type ShoppingListRepository,
  type TransactionManager,
  type VisionIntakeProvider,
  type WebhookSecretStore,
  type WebhookSender,
} from "@agent-meal/core";
import {
  GatewayClient,
  HttpWebhookSender,
  KafkaEventBus,
  MinioObjectStorage,
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgOutboxRepository,
  PgPools,
  PgReceiptJobRepository,
  PgTransactionManager,
  RedisDistributedLock,
  RedisEmailVerificationStore,
  RedisIdempotencyStore,
  RedisPubSub,
  RedisSessionCache,
  RedisSlidingWindowRateLimiter,
  ScryptPasswordHasher,
  SecretEnvelopeCipher,
  StoredWebhookGateway,
  createEmailSenderFromEnv,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
} from "@agent-meal/adapters";
import {
  ConversationCoordinator,
  createRedisConversationRunStore,
  type ConversationRunRedisStore,
  type RunEventPubSub,
} from "./conversation-coordinator.js";
import { extractSessionToken } from "./http-utils.js";
import { createIdempotencyMiddleware } from "./middleware/idempotency.js";
import { createTraceContextMiddleware } from "./middleware/trace-context.js";
import { registerAdminAndCreditRoutes } from "./routes/admin.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerIntakeRoutes } from "./routes/intake.js";
import { registerDomainResourceRoutes } from "./routes/inventory.js";
import type { ServerRouteDeps } from "./routes/types.js";

export const DEFAULT_JSON_BODY_LIMIT_BYTES = 1 * 1024 * 1024; // 1MB
export const DEFAULT_SSE_KEEPALIVE_MS = 20_000;
export const DEFAULT_PRESIGN_EXPIRES_SECONDS = 300;

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join("; ");

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export interface ServerTenantRepos {
  userId: string;
  tx: TransactionManager;
  inventory: InventoryRepository;
  drafts: IntakeDraftRepository;
  receiptJobs: ReceiptJobRepository;
  profile: ProfileRepository;
  audit: AuditRepository;
  shoppingList: ShoppingListRepository;
  reminderSettings: ReminderSettingsRepository;
  mealLogs: MealLogRepository;
  conversations: ConversationRepository;
  pendingActions: PendingActionRepository;
  webhookSecrets: WebhookSecretStore;
}

export interface CreateServerAppOptions {
  trustProxy?: boolean;
  sseKeepaliveMs?: number;
  maxConcurrentRunsPerUser?: number;
  jsonBodyLimitBytes?: number;
  maxUserReceiptBytes?: number;
  defaultInitialCredits?: number;
  presignExpiresSeconds?: number;
  secretsMasterKey?: string | null;
  previousSecretsMasterKeys?: string | string[] | null;
  authRateLimit?: Partial<RateLimitConfig>;
  emailCodeRateLimit?: Partial<RateLimitConfig>;
  reminderTestRateLimit?: Partial<RateLimitConfig>;
  registrationEnabled?: boolean;
  emailVerificationRequired?: boolean;
  emailVerificationStore?: EmailVerificationStore;
  emailSender?: EmailSender;
  emailCodeTtlSeconds?: number;
  emailCodeCooldownSeconds?: number;
  emailCodeMaxAttempts?: number;
  seedAdmin?: { username: string; password: string };
  allowInsecureWebhookLocalForTest?: boolean;

  // Infrastructure / Adapter injection (defaults to PG/Redis/Kafka/MinIO/Gateway)
  pgPools?: PgPools;
  txManager?: TransactionManager;
  controlRepo?: ControlRepository;
  creditRepo?: CreditRepository;
  outboxRepo?: OutboxRepository;
  receiptJobRepo?: ReceiptJobRepository;
  llmUsageRepo?: LlmUsageLedgerRepository;
  tenantReposFactory?: (userId: string) => ServerTenantRepos;
  objectStorage?: ObjectStorage & { checkHealth?: () => Promise<boolean> };
  eventBus?: EventBus & {
    checkHealth?: () => Promise<boolean>;
    close?: () => Promise<void>;
  };
  distributedLock?: DistributedLock;
  rateLimiter?: RateLimiter;
  idempotencyStore?: IdempotencyStore;
  sessionCache?: SessionCache;
  sessionCacheTtlSeconds?: number;
  pubSub?: RunEventPubSub & {
    checkHealth?: () => Promise<boolean>;
    close?: () => Promise<void>;
  };
  conversationRunStore?: ConversationRunRedisStore;
  gatewayClient?: Pick<GatewayClient, "checkReady">;
  webhookSender?: WebhookSender;
  clock?: Clock;
  ids?: IdGenerator;
  logSink?: LogSink;
  checkPostgres?: () => Promise<boolean>;
  checkRedis?: () => Promise<boolean>;
  checkKafka?: () => Promise<boolean>;
  checkS3?: () => Promise<boolean>;
  onClose?: () => Promise<void> | void;
}

export interface ServerAppContext {
  app: Hono<{ Variables: { user: UserAccount } }>;
  authService: AuthService;
  adminService: AdminService;
  creditService: CreditService;
  coordinator: ConversationCoordinator;
  controlRepo: ControlRepository;
  creditRepo: CreditRepository;
  outboxRepo?: OutboxRepository;
  receiptJobRepo?: ReceiptJobRepository;
  llmUsageRepo?: LlmUsageLedgerRepository;
  objectStorage: ObjectStorage;
  eventBus: EventBus;
  distributedLock?: DistributedLock;
  rateLimiter: RateLimiter;
  idempotencyStore: IdempotencyStore;
  sessionCache?: SessionCache;
  pubSub: RunEventPubSub;
  hasSecretsMasterKey: boolean;
  logSink: LogSink;
  ready: Promise<void>;
  beginShutdown: (graceMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
}

function parseNonNegativeIntEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const val = Number(trimmed);
  return Number.isFinite(val) && val >= 0 ? Math.floor(val) : undefined;
}

function parseBooleanEnv(
  raw: string | undefined,
  defaultValue: boolean,
): boolean {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return defaultValue;
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes") return true;
  if (trimmed === "false" || trimmed === "0" || trimmed === "no") return false;
  return defaultValue;
}

async function runHealthCheckWithTimeout(
  fn: () => Promise<boolean>,
  timeoutMs = 2_500,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn().catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createServerApp(
  options: CreateServerAppOptions = {},
): ServerAppContext {
  const trustProxy =
    options.trustProxy ?? process.env.AGENTMEAL_TRUST_PROXY === "1";

  const clock: Clock = options.clock ?? { now: () => new Date() };
  const ids: IdGenerator = options.ids ?? {
    nextId: (prefix = "id") =>
      `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
  };
  const logSink: LogSink =
    options.logSink ?? new StdoutJsonLogSink({ defaultService: "server" });

  const secretCipher = new SecretEnvelopeCipher({
    masterKey: options.secretsMasterKey,
    previousMasterKeys: options.previousSecretsMasterKeys,
  });

  // Lazily construct default PG / Redis / Kafka / S3 / Gateway adapters if not injected
  const pgPools =
    options.pgPools ??
    (!options.txManager || !options.controlRepo || !options.creditRepo
      ? createPgPools()
      : undefined);
  const ownsPgPools = !options.pgPools && Boolean(pgPools);

  const pgTxManager =
    options.txManager instanceof PgTransactionManager
      ? options.txManager
      : pgPools
        ? new PgTransactionManager(pgPools)
        : undefined;
  const txManager: TransactionManager = options.txManager ?? pgTxManager!;

  const controlRepo: ControlRepository =
    options.controlRepo ?? new PgControlRepository(pgTxManager!);
  const creditRepo: CreditRepository =
    options.creditRepo ?? new PgCreditRepository(pgTxManager!);
  const outboxRepo: OutboxRepository | undefined =
    options.outboxRepo ??
    (pgTxManager ? new PgOutboxRepository(pgTxManager) : undefined);
  const receiptJobRepo: ReceiptJobRepository | undefined =
    options.receiptJobRepo ??
    (pgTxManager ? new PgReceiptJobRepository(pgTxManager) : undefined);
  const llmUsageRepo: LlmUsageLedgerRepository | undefined =
    options.llmUsageRepo ??
    (pgTxManager ? new PgLlmUsageLedgerRepository(pgTxManager) : undefined);

  const needsDefaultRedis =
    !options.rateLimiter ||
    !options.idempotencyStore ||
    !options.conversationRunStore;
  const defaultRedis = needsDefaultRedis ? createRedisClient() : undefined;

  const pubSub: RunEventPubSub & {
    checkHealth?: () => Promise<boolean>;
    close?: () => Promise<void>;
  } = options.pubSub ?? new RedisPubSub();
  const ownsPubSub = !options.pubSub;

  const distributedLock: DistributedLock | undefined =
    options.distributedLock ??
    (defaultRedis ? new RedisDistributedLock(defaultRedis) : undefined);

  const rateLimiter: RateLimiter =
    options.rateLimiter ??
    new RedisSlidingWindowRateLimiter(defaultRedis!);

  const idempotencyStore: IdempotencyStore =
    options.idempotencyStore ??
    new RedisIdempotencyStore(defaultRedis!);

  const sessionCache: SessionCache | undefined =
    options.sessionCache ??
    (defaultRedis ? new RedisSessionCache(defaultRedis) : undefined);

  const emailVerificationStore: EmailVerificationStore | undefined =
    "emailVerificationStore" in options
      ? options.emailVerificationStore
      : defaultRedis
        ? new RedisEmailVerificationStore(defaultRedis)
        : undefined;

  const emailSender: EmailSender | undefined =
    "emailSender" in options ? options.emailSender : createEmailSenderFromEnv();

  const conversationRunStore: ConversationRunRedisStore =
    options.conversationRunStore ??
    createRedisConversationRunStore(defaultRedis!);

  const objectStorage =
    options.objectStorage ?? new MinioObjectStorage();

  const eventBus =
    options.eventBus ?? new KafkaEventBus({ clientId: "agentmeal-server" });
  const ownsEventBus = !options.eventBus;

  const gatewayClient: Pick<GatewayClient, "checkReady"> =
    options.gatewayClient ??
    new GatewayClient({
      gatewayUrl: process.env.LLM_GATEWAY_URL ?? "http://localhost:4000",
      internalToken: process.env.LLM_GATEWAY_INTERNAL_TOKEN ?? "",
    });

  const webhookSender: WebhookSender =
    options.webhookSender ??
    new HttpWebhookSender({
      allowInsecureLocalForTest: options.allowInsecureWebhookLocalForTest,
    });

  const tenantReposFactory: (userId: string) => ServerTenantRepos =
    options.tenantReposFactory ??
    ((userId) =>
      createPgTenantRepositories(pgTxManager!, userId, {
        cipher: secretCipher,
      }));

  const maxUserReceiptBytes =
    options.maxUserReceiptBytes ??
    parsePositiveIntEnv(process.env.AGENTMEAL_MAX_USER_RECEIPT_BYTES) ??
    DEFAULT_MAX_USER_RECEIPT_BYTES;
  const presignExpiresSeconds =
    options.presignExpiresSeconds ?? DEFAULT_PRESIGN_EXPIRES_SECONDS;

  const unusedServerVisionProvider: VisionIntakeProvider = {
    extractReceipt() {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Core API 不直接执行视觉识别，请通过异步 receipt-jobs 队列处理。",
        statusCode: 500,
        retryable: false,
      });
    },
  };

  const buildTenantServices = (userId: string) => {
    const repos = tenantReposFactory(userId);
    const inventoryService = new InventoryService(
      repos.inventory,
      repos.audit,
      clock,
      ids,
      repos.tx,
    );
    const shoppingListService = new ShoppingListService(
      repos.shoppingList,
      repos.audit,
      clock,
      ids,
      repos.tx,
    );
    const profileService = new ProfileService(
      repos.profile,
      repos.audit,
      clock,
      ids,
      repos.tx,
    );
    const mealLogService = new MealLogService(
      repos.mealLogs,
      repos.audit,
      clock,
      ids,
      repos.tx,
    );
    const conversationService = new ConversationService(
      repos.conversations,
      repos.pendingActions,
      repos.tx,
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
      repos.tx,
      clock,
      ids,
      shoppingListService,
    );
    const intakeService = new IntakeService(
      repos.drafts,
      repos.inventory,
      repos.audit,
      repos.tx,
      objectStorage,
      unusedServerVisionProvider,
      clock,
      ids,
      shoppingListService,
      {
        maxUserReceiptBytes,
        profileRepo: repos.profile,
      },
    );
    const webhookGateway = new StoredWebhookGateway(
      repos.webhookSecrets,
      webhookSender,
    );
    const reminderService = new ReminderService(
      repos.reminderSettings,
      webhookGateway,
      inventoryService,
      repos.audit,
      clock,
      ids,
      repos.tx,
    );

    return {
      repos,
      inventoryService,
      shoppingListService,
      profileService,
      mealLogService,
      conversationService,
      pendingActionService,
      intakeService,
      reminderService,
    };
  };

  const passwordHasher = new ScryptPasswordHasher();
  const creditService = new CreditService(
    creditRepo,
    controlRepo,
    clock,
    ids,
    txManager,
    {
      defaultInitialCredits:
        options.defaultInitialCredits ??
        parseNonNegativeIntEnv(process.env.AGENTMEAL_INITIAL_CREDITS),
    },
  );
  const registrationEnabled =
    options.registrationEnabled ??
    parseBooleanEnv(process.env.AUTH_REGISTRATION_ENABLED, true);
  const emailVerificationRequired =
    options.emailVerificationRequired ??
    parseBooleanEnv(process.env.AUTH_EMAIL_VERIFICATION_ENABLED, true);
  const authService = new AuthService(
    controlRepo,
    txManager,
    passwordHasher,
    clock,
    ids,
    creditService,
    {
      registrationEnabled,
      emailVerificationRequired,
      emailVerificationStore,
      emailSender,
      verificationCodeSecret:
        options.secretsMasterKey ?? process.env.AGENTMEAL_SECRETS_MASTER_KEY,
      emailCodeTtlSeconds: options.emailCodeTtlSeconds,
      emailCodeCooldownSeconds: options.emailCodeCooldownSeconds,
      emailCodeMaxAttempts: options.emailCodeMaxAttempts,
      sessionCache,
      sessionCacheTtlSeconds: options.sessionCacheTtlSeconds,
    },
  );
  const coordinator = new ConversationCoordinator(
    conversationRunStore,
    pubSub,
    clock,
    ids,
    { maxConcurrentRunsPerUser: options.maxConcurrentRunsPerUser },
  );
  const adminService = new AdminService(
    controlRepo,
    txManager,
    creditRepo,
    clock,
    ids,
    {
      onUserDisabled: async (disabledUserId) => {
        await authService.invalidateUserSessions(disabledUserId);
        await coordinator.cancelAllForUser(disabledUserId).catch(() => {});
      },
      isLlmGatewayConfigured: async () => {
        const readyz = await gatewayClient.checkReady({ timeoutMs: 2_000 });
        return readyz.ok;
      },
    },
  );

  const ready: Promise<void> = options.seedAdmin
    ? authService
        .ensureSeedAdmin(
          options.seedAdmin.username,
          options.seedAdmin.password,
        )
        .then(() => undefined)
    : Promise.resolve();

  const authRateLimitCfg: RateLimitConfig = {
    windowMs: Math.max(1_000, options.authRateLimit?.windowMs ?? 60_000),
    maxRequests: Math.max(1, options.authRateLimit?.maxRequests ?? 15),
  };
  const emailCodeRateLimitCfg: RateLimitConfig = {
    windowMs: Math.max(
      1_000,
      options.emailCodeRateLimit?.windowMs ?? 15 * 60_000,
    ),
    maxRequests: Math.max(1, options.emailCodeRateLimit?.maxRequests ?? 10),
  };
  const reminderTestRateLimitCfg: RateLimitConfig = {
    windowMs: Math.max(
      1_000,
      options.reminderTestRateLimit?.windowMs ?? 60_000,
    ),
    maxRequests: Math.max(1, options.reminderTestRateLimit?.maxRequests ?? 5),
  };

  const enforceRateLimit = async (
    key: string,
    cfg: RateLimitConfig,
  ): Promise<void> => {
    const res = await rateLimiter.consume(
      key,
      cfg.maxRequests,
      cfg.windowMs,
      clock.now().getTime(),
    );
    if (!res.allowed) {
      throw new AppError({
        code: "RATE_LIMITED",
        message: "尝试过于频繁，请稍后再试。",
        statusCode: 429,
        retryable: true,
        details: {
          remaining: res.remaining,
          resetAtMs: res.resetAtMs,
        },
      });
    }
  };

  const jsonBodyLimitBytes =
    options.jsonBodyLimitBytes ?? DEFAULT_JSON_BODY_LIMIT_BYTES;
  const sseKeepaliveMs = Math.max(
    50,
    options.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS,
  );

  let draining = false;
  let closed = false;
  let inFlightRequests = 0;
  const drainWaiters: Array<() => void> = [];
  const activeSseControllers = new Set<AbortController>();

  const notifyDrain = () => {
    if (inFlightRequests === 0 && drainWaiters.length > 0) {
      while (drainWaiters.length > 0) {
        drainWaiters.shift()?.();
      }
    }
  };

  const app = new Hono<{ Variables: { user: UserAccount } }>();

  const applySecurityHeaders = (res: Response | undefined) => {
    if (!res) return;
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("X-Frame-Options", "DENY");
    res.headers.set("Referrer-Policy", "same-origin");
    res.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  };

  // Track in-flight requests, bind TraceContext ALS, await startup ready, and apply security headers
  app.use("*", createTraceContextMiddleware(ids, "server"));
  app.use("*", async (c, next) => {
    inFlightRequests += 1;
    try {
      await ready;
      await next();
      applySecurityHeaders(c.res);
    } finally {
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      notifyDrain();
    }
  });

  // HTTP JSON body hard limit (1MB)
  const jsonLimiter = bodyLimit({
    maxSize: jsonBodyLimitBytes,
    onError: (c) =>
      c.json(
        new AppError({
          code: "PAYLOAD_TOO_LARGE",
          message: "请求体超过大小限制。",
          statusCode: 413,
        }).toApiError(),
        413,
      ),
  });
  app.use("/api/*", jsonLimiter);

  // Same-origin CSRF check for state-changing requests
  const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
  app.use("/api/v1/*", async (c, next) => {
    if (WRITE_METHODS.has(c.req.method.toUpperCase())) {
      const originHeader = c.req.header("origin")?.trim();
      if (originHeader) {
        let requestOrigin: string;
        try {
          requestOrigin = new URL(originHeader).origin;
        } catch {
          throw new AppError({
            code: "FORBIDDEN",
            message: "非法的请求来源（Origin）。",
            statusCode: 403,
          });
        }

        const reqUrl = new URL(c.req.url);
        const forwardedProto = trustProxy
          ? c.req
              .header("x-forwarded-proto")
              ?.split(",")[0]
              ?.trim()
              .toLowerCase()
          : undefined;
        const proto =
          forwardedProto === "http" || forwardedProto === "https"
            ? forwardedProto
            : reqUrl.protocol.replace(":", "");
        const forwardedHost = trustProxy
          ? c.req.header("x-forwarded-host")?.split(",")[0]?.trim()
          : undefined;
        const host =
          forwardedHost || c.req.header("host")?.trim() || reqUrl.host;

        let expectedOrigin: string;
        try {
          expectedOrigin = new URL(`${proto}://${host}`).origin;
        } catch {
          expectedOrigin = reqUrl.origin;
        }

        if (requestOrigin !== expectedOrigin) {
          throw new AppError({
            code: "FORBIDDEN",
            message: "禁止跨站写请求（Origin 同源校验失败）。",
            statusCode: 403,
          });
        }
      } else if (
        c.req.header("sec-fetch-site")?.trim().toLowerCase() === "cross-site"
      ) {
        throw new AppError({
          code: "FORBIDDEN",
          message: "禁止跨站写请求。",
          statusCode: 403,
        });
      }
    }
    await next();
  });

  // Reject new API work during graceful shutdown drain (keep health probe alive)
  app.use("/api/v1/*", async (c, next) => {
    if (draining && c.req.path !== "/api/v1/health") {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "服务正在停机维护，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    }
    await next();
  });

  app.onError(async (err, c) => {
    if (err instanceof AppError) {
      await logSink.write({
        level: err.statusCode >= 500 ? "error" : "warn",
        path: c.req.path,
        code: err.code,
        message: err.message,
        details: err.details,
      });
      if (
        err.code === "RATE_LIMITED" &&
        typeof err.details?.resetAtMs === "number"
      ) {
        const retrySec = Math.max(
          1,
          Math.ceil((err.details.resetAtMs - clock.now().getTime()) / 1000),
        );
        c.header("Retry-After", String(retrySec));
      }
      return c.json(err.toApiError(), err.statusCode as 400);
    }

    if (err instanceof ZodError) {
      const appErr = new AppError({
        code: "VALIDATION_ERROR",
        message: "请求参数校验失败。",
        statusCode: 400,
        details: {
          issues: err.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
      });
      await logSink.write({
        level: "warn",
        path: c.req.path,
        code: appErr.code,
        details: appErr.details,
      });
      return c.json(appErr.toApiError(), 400);
    }

    const appErr = new AppError({
      code: "INTERNAL_ERROR",
      message: "服务内部错误，请稍后重试。",
      statusCode: 500,
      retryable: true,
    });
    await logSink.write({
      level: "error",
      path: c.req.path,
      code: appErr.code,
      error: redact(err),
    });
    return c.json(appErr.toApiError(), 500);
  });

  // Container liveness & readiness probes
  app.get("/healthz", (c) =>
    c.json({ ok: true, status: "healthy", service: "server" }),
  );

  app.get("/readyz", async (c) => {
    if (draining || closed) {
      return c.json(
        {
          ok: false,
          status: "draining",
          checks: {
            postgres: "draining",
            redis: "draining",
            kafka: "draining",
            s3: "draining",
          },
        },
        503,
      );
    }

    const pgCheck = options.checkPostgres
      ? options.checkPostgres
      : pgPools
        ? async () => {
            await pgPools.ping();
            return true;
          }
        : async () => true;

    const redisCheck = options.checkRedis
      ? options.checkRedis
      : defaultRedis
        ? () => pingRedis(defaultRedis)
        : pubSub.checkHealth
          ? () => pubSub.checkHealth!()
          : async () => true;

    const kafkaCheck = options.checkKafka
      ? options.checkKafka
      : eventBus.checkHealth
        ? () => eventBus.checkHealth!()
        : async () => true;

    const s3Check = options.checkS3
      ? options.checkS3
      : objectStorage.checkHealth
        ? () => objectStorage.checkHealth!()
        : async () => true;

    const [pgOk, redisOk, kafkaOk, s3Ok] = await Promise.all([
      runHealthCheckWithTimeout(pgCheck),
      runHealthCheckWithTimeout(redisCheck),
      runHealthCheckWithTimeout(kafkaCheck),
      runHealthCheckWithTimeout(s3Check),
    ]);

    const ok = pgOk && redisOk && kafkaOk && s3Ok;
    return c.json(
      {
        ok,
        status: ok ? "ready" : "not_ready",
        checks: {
          postgres: pgOk ? "ok" : "error",
          redis: redisOk ? "ok" : "error",
          kafka: kafkaOk ? "ok" : "error",
          s3: s3Ok ? "ok" : "error",
        },
      },
      ok ? 200 : 503,
    );
  });

  const routeDeps: ServerRouteDeps = {
    trustProxy,
    sseKeepaliveMs,
    maxUserReceiptBytes,
    presignExpiresSeconds,
    authService,
    adminService,
    creditService,
    coordinator,
    conversationRunStore,
    objectStorage,
    eventBus,
    pubSub,
    clock,
    ids,
    activeSseControllers,
    authRateLimitCfg,
    emailCodeRateLimitCfg,
    reminderTestRateLimitCfg,
    enforceRateLimit,
    buildTenantServices,
  };

  // Public health & auth endpoints
  app.get("/api/v1/health", (c) =>
    c.json({ status: "ok", version: PROTOCOL_VERSION }),
  );
  registerAuthRoutes(app, routeDeps);

  // Authentication middleware for all protected /api/v1/* endpoints
  app.use("/api/v1/*", async (c, next) => {
    const reqPath = c.req.path;
    if (reqPath === "/api/v1/health" || reqPath.startsWith("/api/v1/auth/")) {
      await next();
      return;
    }

    const token = extractSessionToken(c.req.raw.headers);
    const user = token ? await authService.verifySession(token) : null;
    if (!user) {
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "请先登录后再访问。",
        statusCode: 401,
      });
    }

    c.set("user", user);
    const trace = getTraceContext();
    if (trace) {
      trace.userId = user.id;
    }
    await next();
  });

  // Idempotency-Key middleware on critical mutating routes
  const idempotencyMiddleware = createIdempotencyMiddleware(idempotencyStore);
  app.use("/api/v1/receipt-jobs", idempotencyMiddleware);
  app.use("/api/v1/intake-drafts/:id/confirm", idempotencyMiddleware);
  app.use("/api/v1/pending-actions/:id/decision", idempotencyMiddleware);
  app.use("/api/v1/admin/users/:id/credits", idempotencyMiddleware);

  // Protected domain route modules
  registerAdminAndCreditRoutes(app, routeDeps);
  registerIntakeRoutes(app, routeDeps);
  registerDomainResourceRoutes(app, routeDeps);
  registerConversationRoutes(app, routeDeps);

  let closePromise: Promise<void> | null = null;
  const closeResources = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      for (const controller of activeSseControllers) {
        controller.abort();
      }
      if (ownsPubSub && pubSub.close) {
        await pubSub.close().catch(() => {});
      }
      if (defaultRedis) {
        await defaultRedis.quit().catch(() => {});
      }
      if (ownsEventBus && eventBus.close) {
        await eventBus.close().catch(() => {});
      }
      if (ownsPgPools && pgPools) {
        await pgPools.close().catch(() => {});
      }
      if (options.onClose) {
        await options.onClose();
      }
    })();
    return closePromise;
  };

  let shutdownPromise: Promise<void> | null = null;
  const beginShutdown = (graceMs = 10_000): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      draining = true;
      for (const controller of activeSseControllers) {
        controller.abort();
      }
      if (inFlightRequests > 0) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, Math.max(50, graceMs));
          timer.unref?.();
          drainWaiters.push(finish);
        });
      }
      await closeResources();
    })();
    return shutdownPromise;
  };

  return {
    app,
    authService,
    adminService,
    creditService,
    coordinator,
    controlRepo,
    creditRepo,
    outboxRepo,
    receiptJobRepo,
    llmUsageRepo,
    objectStorage,
    eventBus,
    distributedLock,
    rateLimiter,
    idempotencyStore,
    sessionCache,
    pubSub,
    hasSecretsMasterKey: secretCipher.hasCurrentMasterKey(),
    logSink,
    ready,
    beginShutdown,
    close: closeResources,
  };
}
