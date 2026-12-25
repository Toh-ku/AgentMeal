import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { ZodError } from "zod";
import {
  CreateReceiptJobInputSchema,
  MAX_RECEIPT_IMAGE_BYTES,
  PROTOCOL_VERSION,
  ReceiptJobProgressEventSchema,
  ReceiptUploadPresignRequestSchema,
  SendMessageInputSchema,
  type ConversationCommandEvent,
  type ReceiptJob,
  type ReceiptJobPayload,
  type ReceiptJobProgressEvent,
  type SequencedConversationEvent,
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
  type ShoppingListRepository,
  type StoredWebhookSecrets,
  type TransactionManager,
  type VisionIntakeProvider,
  type WebhookSecretStore,
  type WebhookSender,
} from "@agent-meal/core";
import {
  GatewayClient,
  HttpWebhookSender,
  KAFKA_TOPICS,
  KafkaEventBus,
  MinioObjectStorage,
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgOutboxRepository,
  PgPools,
  PgReceiptJobRepository,
  PgSystemSecretStore,
  PgTransactionManager,
  RedisDistributedLock,
  RedisIdempotencyStore,
  RedisPubSub,
  RedisSlidingWindowRateLimiter,
  ScryptPasswordHasher,
  SecretEnvelopeCipher,
  StoredWebhookGateway,
  WEBHOOK_SECRET_INVALIDATION_CHANNEL,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
} from "@agent-meal/adapters";
import {
  ConversationCoordinator,
  convEventsChannel,
  createRedisConversationRunStore,
  isTerminalAgentEventType,
  parseActiveConvValue,
  parseSequencedEventRaw,
  type ConversationRunRedisStore,
  type RunEventPubSub,
} from "./conversation-coordinator.js";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  extractSessionToken,
  isHttpsRequest,
  resolveClientIp,
} from "./http-utils.js";
import { createIdempotencyMiddleware } from "./middleware/idempotency.js";
import { createTraceContextMiddleware } from "./middleware/trace-context.js";
import {
  CachedWebhookSecretStore,
  SecretMemoryCache,
} from "./secret-cache.js";

export const DEFAULT_JSON_BODY_LIMIT_BYTES = 1 * 1024 * 1024; // 1MB
export const DEFAULT_SSE_KEEPALIVE_MS = 20_000;
export const DEFAULT_PRESIGN_EXPIRES_SECONDS = 300;
export const DEFAULT_WEBHOOK_CACHE_TTL_MS = 60_000;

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
  webDistDir?: string;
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
  reminderTestRateLimit?: Partial<RateLimitConfig>;
  bootstrapAdmin?: { username: string; password: string };
  allowInsecureWebhookLocalForTest?: boolean;

  // Infrastructure / Adapter injection (defaults to PG/Redis/Kafka/MinIO/Gateway)
  pgPools?: PgPools;
  txManager?: TransactionManager;
  controlRepo?: ControlRepository;
  creditRepo?: CreditRepository;
  outboxRepo?: OutboxRepository;
  receiptJobRepo?: ReceiptJobRepository;
  llmUsageRepo?: LlmUsageLedgerRepository;
  systemSecretStore?: PgSystemSecretStore;
  tenantReposFactory?: (userId: string) => ServerTenantRepos;
  objectStorage?: ObjectStorage & { checkHealth?: () => Promise<boolean> };
  eventBus?: EventBus & {
    checkHealth?: () => Promise<boolean>;
    close?: () => Promise<void>;
  };
  distributedLock?: DistributedLock;
  rateLimiter?: RateLimiter;
  idempotencyStore?: IdempotencyStore;
  pubSub?: RunEventPubSub & {
    checkHealth?: () => Promise<boolean>;
    close?: () => Promise<void>;
  };
  conversationRunStore?: ConversationRunRedisStore;
  gatewayClient?: Pick<GatewayClient, "checkReady">;
  webhookSender?: WebhookSender;
  webhookSecretCache?: SecretMemoryCache<StoredWebhookSecrets | null>;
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
  systemSecretStore?: PgSystemSecretStore;
  objectStorage: ObjectStorage;
  eventBus: EventBus;
  distributedLock?: DistributedLock;
  rateLimiter: RateLimiter;
  idempotencyStore: IdempotencyStore;
  pubSub: RunEventPubSub;
  hasSecretsMasterKey: boolean;
  logSink: LogSink;
  ready: Promise<void>;
  beginShutdown: (graceMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

const MIME_EXT_MAP: Record<"image/jpeg" | "image/png" | "image/webp", string> =
  {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
  };

function isValidUserReceiptObjectKey(
  userId: string,
  objectKey: string,
): { valid: boolean; traversal: boolean } {
  if (
    !objectKey ||
    objectKey.startsWith("/") ||
    objectKey.includes("..") ||
    objectKey.includes("\\")
  ) {
    return { valid: false, traversal: true };
  }
  const escapedUserId = userId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `^receipts/${escapedUserId}/[0-9]{4}-[0-9]{2}/[a-zA-Z0-9_-]+\\.(jpg|png|webp)$`,
  );
  return { valid: re.test(objectKey), traversal: false };
}

function receiptJobChannel(jobId: string): string {
  return `receipt:job:${jobId}`;
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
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
  const systemSecretStore: PgSystemSecretStore | undefined =
    options.systemSecretStore ??
    (pgTxManager
      ? new PgSystemSecretStore(pgTxManager, secretCipher)
      : undefined);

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

  const webhookSecretCache =
    options.webhookSecretCache ??
    new SecretMemoryCache<StoredWebhookSecrets | null>({
      ttlMs: DEFAULT_WEBHOOK_CACHE_TTL_MS,
    });

  const tenantReposFactory: (userId: string) => ServerTenantRepos =
    options.tenantReposFactory ??
    ((userId) =>
      createPgTenantRepositories(pgTxManager!, userId, {
        pubSub,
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
    const cachedWebhookSecretStore = new CachedWebhookSecretStore(
      userId,
      repos.webhookSecrets,
      webhookSecretCache,
    );
    const webhookGateway = new StoredWebhookGateway(
      cachedWebhookSecretStore,
      webhookSender,
      {
        cacheTtlMs: 0,
        pubSub,
        userId,
      },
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
        parsePositiveIntEnv(process.env.AGENTMEAL_INITIAL_CREDITS),
    },
  );
  const authService = new AuthService(
    controlRepo,
    txManager,
    passwordHasher,
    clock,
    ids,
    creditService,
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
        webhookSecretCache.delete(disabledUserId);
        await pubSub
          .publish(
            WEBHOOK_SECRET_INVALIDATION_CHANNEL,
            JSON.stringify({ userId: disabledUserId }),
          )
          .catch(() => {});
        await coordinator.cancelAllForUser(disabledUserId).catch(() => {});
      },
      isLlmGatewayConfigured: async () => {
        const readyz = await gatewayClient.checkReady({ timeoutMs: 2_000 });
        return readyz.ok;
      },
    },
  );

  // Subscribe to cross-replica webhook secret cache invalidations
  let unsubscribeWebhookInvalidation: (() => Promise<void>) | null = null;
  const subscribeWebhookInvalidation = pubSub
    .subscribe(WEBHOOK_SECRET_INVALIDATION_CHANNEL, (message) => {
      try {
        const parsed = JSON.parse(message) as { userId?: string };
        if (typeof parsed.userId === "string" && parsed.userId.length > 0) {
          webhookSecretCache.delete(parsed.userId);
          return;
        }
      } catch {
        // Fallback to clearing cache on malformed payload
      }
      webhookSecretCache.clear();
    })
    .then((unsub) => {
      unsubscribeWebhookInvalidation = unsub;
    })
    .catch((err) => {
      void logSink.write({
        level: "warn",
        code: "WEBHOOK_CACHE_SUBSCRIBE_FAILED",
        message: "订阅 Redis 凭据缓存失效频道失败",
        error: redact(err),
      });
    });

  const ready: Promise<void> = Promise.all([
    subscribeWebhookInvalidation,
    options.bootstrapAdmin
      ? authService
          .ensureEnvAdmin(
            options.bootstrapAdmin.username,
            options.bootstrapAdmin.password,
          )
          .then(() => undefined)
      : Promise.resolve(),
  ]).then(() => undefined);

  const authRateLimitCfg: RateLimitConfig = {
    windowMs: Math.max(1_000, options.authRateLimit?.windowMs ?? 60_000),
    maxRequests: Math.max(1, options.authRateLimit?.maxRequests ?? 15),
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

  // Kubernetes liveness & readiness probes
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

  // Public health & auth endpoints
  app.get("/api/v1/health", (c) =>
    c.json({ status: "ok", version: PROTOCOL_VERSION }),
  );

  app.get("/api/v1/auth/status", async (c) => {
    const token = extractSessionToken(c.req.raw.headers);
    return c.json(await authService.getAuthStatus(token));
  });

  app.post("/api/v1/auth/bootstrap", async (c) => {
    const ip = resolveClientIp(c.req.raw.headers, trustProxy);
    await enforceRateLimit(`auth:bootstrap:${ip}`, authRateLimitCfg);
    const body = await c.req.json();
    const { user, sessionToken } = await authService.bootstrapAdmin(body);
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildSessionCookieHeader(sessionToken, secure));
    return c.json(
      { authenticated: true, bootstrapRequired: false, user },
      201,
    );
  });

  app.post("/api/v1/auth/register", async (c) => {
    const ip = resolveClientIp(c.req.raw.headers, trustProxy);
    await enforceRateLimit(`auth:register:${ip}`, authRateLimitCfg);
    const body = await c.req.json();
    const { user, sessionToken } = await authService.registerWithInvite(body);
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildSessionCookieHeader(sessionToken, secure));
    return c.json(
      { authenticated: true, bootstrapRequired: false, user },
      201,
    );
  });

  app.post("/api/v1/auth/login", async (c) => {
    const ip = resolveClientIp(c.req.raw.headers, trustProxy);
    await enforceRateLimit(`auth:login_ip:${ip}`, authRateLimitCfg);
    const body = (await c.req.json()) as { username?: unknown };
    if (typeof body.username === "string" && body.username.trim().length > 0) {
      await enforceRateLimit(
        `auth:login_user:${body.username.trim().toLowerCase()}`,
        authRateLimitCfg,
      );
    }
    const { user, sessionToken } = await authService.login(
      body as { username: string; password: string },
    );
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildSessionCookieHeader(sessionToken, secure));
    return c.json({
      authenticated: true,
      bootstrapRequired: false,
      user,
    });
  });

  app.post("/api/v1/auth/logout", async (c) => {
    const token = extractSessionToken(c.req.raw.headers);
    await authService.logout(token);
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildClearSessionCookieHeader(secure));
    return c.json({
      authenticated: false,
      bootstrapRequired: await authService.isBootstrapRequired(),
      user: null,
    });
  });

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

  // Admin control-plane routes (role === "admin" strictly enforced in AdminService)
  app.get("/api/v1/admin/overview", async (c) => {
    const overview = await adminService.getOverview(c.get("user"));
    return c.json({ overview });
  });

  app.get("/api/v1/admin/invites", async (c) => {
    const invites = await adminService.listInvites(c.get("user"));
    return c.json({ invites });
  });

  app.post("/api/v1/admin/invites", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const invite = await adminService.createInvite(
      c.get("user"),
      body as {
        maxUses: number;
        expiresInDays?: number | null;
        note?: string | null;
      },
    );
    return c.json({ invite }, 201);
  });

  app.delete("/api/v1/admin/invites/:id", async (c) => {
    const invite = await adminService.revokeInvite(
      c.get("user"),
      c.req.param("id"),
    );
    return c.json({ invite });
  });

  app.get("/api/v1/admin/users", async (c) => {
    const users = await adminService.listUsers(c.get("user"));
    return c.json({ users });
  });

  app.patch("/api/v1/admin/users/:id", async (c) => {
    const body = await c.req.json();
    const user = await adminService.updateUser(
      c.get("user"),
      c.req.param("id"),
      body,
    );
    return c.json({ user });
  });

  app.post("/api/v1/admin/users/:id/credits", async (c) => {
    const targetUserId = c.req.param("id");
    const body = (await c.req.json()) as {
      deltaCredits?: number;
      reason?: string;
    };
    await creditService.adminAdjust({
      actor: c.get("user"),
      targetUserId,
      deltaCredits: body.deltaCredits as number,
      reason: body.reason as string,
    });
    const view = await creditService.getAccountView(targetUserId);
    return c.json(view);
  });

  // Account token credits
  app.get("/api/v1/credits", async (c) => {
    const view = await creditService.getAccountView(c.get("user").id);
    return c.json(view);
  });

  // Presigned receipt upload & async receipt jobs
  app.post("/api/v1/receipt-uploads/presign", async (c) => {
    const user = c.get("user");
    const body = ReceiptUploadPresignRequestSchema.parse(await c.req.json());
    const tenant = buildTenantServices(user.id);

    const stats = await tenant.intakeService.getReceiptStorageStats();
    const incomingBytes = body.files.reduce(
      (sum, file) => sum + file.sizeBytes,
      0,
    );
    if (stats.unpurgedBytes + incomingBytes > maxUserReceiptBytes) {
      throw new AppError({
        code: "PAYLOAD_TOO_LARGE",
        message:
          "小票原图存储已达配额上限，请先前往「画像与设置」一键清理已确认或失败原图后再上传。",
        statusCode: 413,
        retryable: false,
        details: {
          unpurgedBytes: stats.unpurgedBytes,
          incomingBytes,
          maxUserReceiptBytes,
        },
      });
    }

    const yyyyMm = clock.now().toISOString().slice(0, 7);
    const targets = await Promise.all(
      body.files.map(async (file) => {
        const ext = MIME_EXT_MAP[file.contentType];
        const objectKey = `receipts/${user.id}/${yyyyMm}/${crypto.randomUUID()}.${ext}`;
        const signed = await objectStorage.createPresignedUploadUrl({
          objectKey,
          contentType: file.contentType,
          maxBytes: file.sizeBytes,
          expiresInSeconds: presignExpiresSeconds,
        });
        return {
          objectKey,
          uploadUrl: signed.uploadUrl,
          method: "PUT" as const,
          headers: signed.headers,
          expiresAt: signed.expiresAt,
        };
      }),
    );

    return c.json({ targets });
  });

  app.post("/api/v1/receipt-jobs", async (c) => {
    const user = c.get("user");
    const body = CreateReceiptJobInputSchema.parse(await c.req.json());

    for (const objectKey of body.objectKeys) {
      const check = isValidUserReceiptObjectKey(user.id, objectKey);
      if (check.traversal) {
        throw new AppError({
          code: "PATH_TRAVERSAL_BLOCKED",
          message: "非法的对象存储路径。",
          statusCode: 403,
        });
      }
      if (!check.valid) {
        throw new AppError({
          code: objectKey.startsWith("receipts/usr_")
            ? "FORBIDDEN"
            : "VALIDATION_ERROR",
          message: `非法的 objectKey 或无权访问该对象: ${objectKey}`,
          statusCode: objectKey.startsWith("receipts/usr_") ? 403 : 400,
        });
      }
    }

    let totalHeadBytes = 0;
    for (const objectKey of body.objectKeys) {
      const head = await objectStorage.headObject(objectKey);
      if (!head.exists || head.sizeBytes <= 0) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: `上传的对象不存在或为空，请重新上传: ${objectKey}`,
          statusCode: 400,
        });
      }
      if (head.sizeBytes > MAX_RECEIPT_IMAGE_BYTES) {
        throw new AppError({
          code: "PAYLOAD_TOO_LARGE",
          message: "上传图片超过 10MB 限制。",
          statusCode: 413,
        });
      }
      totalHeadBytes += head.sizeBytes;
    }

    const tenant = buildTenantServices(user.id);
    const stats = await tenant.intakeService.getReceiptStorageStats();
    if (stats.unpurgedBytes + totalHeadBytes > maxUserReceiptBytes) {
      throw new AppError({
        code: "PAYLOAD_TOO_LARGE",
        message:
          "小票原图存储已达配额上限，请先前往「画像与设置」一键清理已确认或失败原图后再上传。",
        statusCode: 413,
        retryable: false,
        details: {
          unpurgedBytes: stats.unpurgedBytes,
          incomingBytes: totalHeadBytes,
          maxUserReceiptBytes,
        },
      });
    }

    const nowIso = clock.now().toISOString();
    const jobId = ids.nextId("job");
    const freeze = await creditService.freezeForVision(user.id, jobId);

    const jobToCreate: ReceiptJob = {
      id: jobId,
      userId: user.id,
      sourceType: body.sourceType,
      objectKeys: body.objectKeys,
      status: "queued",
      draftId: null,
      currentStage: null,
      currentOperator: null,
      errorCode: null,
      errorMessage: null,
      creditReservationId: freeze.reservationId,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };

    let createdJob: ReceiptJob;
    try {
      createdJob = await tenant.repos.receiptJobs.create(jobToCreate);
    } catch (err) {
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "receipt_job",
          referenceId: jobId,
          reason: "小票识别任务创建失败退还额度",
        })
        .catch(() => {});
      throw err;
    }

    const trace = getTraceContext();
    const payload: ReceiptJobPayload = {
      jobId,
      traceId: trace?.traceId ?? ids.nextId("trc"),
      requestId: trace?.requestId ?? ids.nextId("req"),
      userId: user.id,
      sourceType: body.sourceType,
      objectKeys: body.objectKeys,
      creditReservationId: freeze.reservationId,
      createdAt: nowIso,
    };

    try {
      await eventBus.publish(KAFKA_TOPICS.RECEIPT_JOBS, jobId, payload, {
        "x-trace-id": payload.traceId,
        "x-request-id": payload.requestId,
        "x-user-id": user.id,
      });
    } catch (err) {
      const failIso = clock.now().toISOString();
      await tenant.repos.receiptJobs
        .markFailed(
          jobId,
          "SERVICE_UNAVAILABLE",
          "小票识别任务入队失败，请稍后重试。",
          failIso,
        )
        .catch(() => {});
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "receipt_job",
          referenceId: jobId,
          reason: "小票识别任务投递 Kafka 失败退还额度",
        })
        .catch(() => {});

      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "小票识别任务入队失败，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    }

    return c.json(
      {
        jobId: createdJob.id,
        status: createdJob.status,
        job: createdJob,
      },
      202,
    );
  });

  app.get("/api/v1/receipt-jobs/:id", async (c) => {
    const user = c.get("user");
    const tenant = buildTenantServices(user.id);
    const job = await tenant.repos.receiptJobs.findById(c.req.param("id"));
    if (!job) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到小票识别任务: ${c.req.param("id")}`,
        statusCode: 404,
      });
    }
    return c.json({ job });
  });

  app.get("/api/v1/receipt-jobs/:id/stream", async (c) => {
    const user = c.get("user");
    const jobId = c.req.param("id");
    const tenant = buildTenantServices(user.id);

    // Subscribe to Redis Pub/Sub BEFORE reading PG state to prevent missed events
    const bufferedEvents: ReceiptJobProgressEvent[] = [];
    let liveHandler: ((ev: ReceiptJobProgressEvent) => void) | null = null;
    const unsubscribe = await pubSub.subscribe(
      receiptJobChannel(jobId),
      (rawMsg) => {
        try {
          const parsed = ReceiptJobProgressEventSchema.safeParse(
            JSON.parse(rawMsg),
          );
          if (!parsed.success) return;
          if (liveHandler) {
            liveHandler(parsed.data);
          } else {
            bufferedEvents.push(parsed.data);
          }
        } catch {
          // ignore malformed event frames
        }
      },
    );

    let job: ReceiptJob | null;
    try {
      job = await tenant.repos.receiptJobs.findById(jobId);
    } catch (err) {
      await unsubscribe().catch(() => {});
      throw err;
    }

    if (!job) {
      await unsubscribe().catch(() => {});
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到小票识别任务: ${jobId}`,
        statusCode: 404,
      });
    }

    const streamAbortController = new AbortController();
    activeSseControllers.add(streamAbortController);

    return streamSSE(c, async (stream) => {
      let streamAborted = false;
      let terminalEnqueued = false;
      let writeChain: Promise<void> = Promise.resolve();
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const abortLocalStream = () => {
        if (streamAborted) return;
        streamAborted = true;
        resolveDone();
      };

      const finishLocalStream = () => {
        terminalEnqueued = true;
        resolveDone();
      };

      const enqueueWrite = (fn: () => Promise<unknown>) => {
        writeChain = writeChain
          .then(async () => {
            if (streamAborted || stream.aborted) return;
            await fn();
          })
          .catch(() => {
            abortLocalStream();
          });
      };

      const emitEvent = (ev: ReceiptJobProgressEvent) => {
        if (terminalEnqueued || streamAborted) return;
        enqueueWrite(() =>
          stream.writeSSE({
            event: ev.type,
            data: JSON.stringify(ev),
          }),
        );
        if (ev.type === "job_completed" || ev.type === "job_failed") {
          finishLocalStream();
        }
      };

      const keepaliveTimer = setInterval(() => {
        if (!terminalEnqueued && !streamAborted) {
          enqueueWrite(() => stream.write(": ping\n\n"));
        }
      }, sseKeepaliveMs);
      keepaliveTimer.unref?.();

      if (c.req.raw.signal.aborted || streamAbortController.signal.aborted) {
        abortLocalStream();
      } else {
        c.req.raw.signal.addEventListener("abort", abortLocalStream, {
          once: true,
        });
        streamAbortController.signal.addEventListener(
          "abort",
          abortLocalStream,
          { once: true },
        );
      }
      stream.onAbort(abortLocalStream);

      try {
        if (job.status === "succeeded" && job.draftId) {
          const draft = await tenant.repos.drafts
            .findDraftById(job.draftId)
            .catch(() => null);
          emitEvent({
            type: "job_status",
            jobId: job.id,
            status: job.status,
            stage: job.currentStage,
            operator: job.currentOperator,
          });
          emitEvent({
            type: "job_completed",
            jobId: job.id,
            draftId: job.draftId,
            cacheHit: Boolean(draft?.cacheHit),
          });
        } else if (job.status === "failed") {
          emitEvent({
            type: "job_status",
            jobId: job.id,
            status: job.status,
            stage: job.currentStage,
            operator: job.currentOperator,
          });
          emitEvent({
            type: "job_failed",
            jobId: job.id,
            code: job.errorCode ?? "VLM_EXTRACTION_FAILED",
            message: job.errorMessage ?? "小票识别失败，请重试。",
            retryable: true,
          });
        } else {
          emitEvent({
            type: "job_status",
            jobId: job.id,
            status: job.status,
            stage: job.currentStage,
            operator: job.currentOperator,
          });

          for (const buffered of bufferedEvents) {
            if (terminalEnqueued || streamAborted) break;
            emitEvent(buffered);
          }

          if (!terminalEnqueued && !streamAborted) {
            liveHandler = emitEvent;
            await donePromise;
          }
        }
        await writeChain;
      } finally {
        clearInterval(keepaliveTimer);
        streamAborted = true;
        liveHandler = null;
        await unsubscribe().catch(() => {});
        c.req.raw.signal.removeEventListener("abort", abortLocalStream);
        streamAbortController.signal.removeEventListener(
          "abort",
          abortLocalStream,
        );
        activeSseControllers.delete(streamAbortController);
      }
    });
  });

  app.get("/api/v1/intake-drafts/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const draft = await tenant.intakeService.getDraft(c.req.param("id"));
    return c.json({ draft });
  });

  app.post("/api/v1/intake-drafts/:id/confirm", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.intakeService.confirmDraft(
      c.req.param("id"),
      body,
    );
    return c.json(result);
  });

  app.get("/api/v1/inventory", async (c) => {
    const query = c.req.query();
    const tenant = buildTenantServices(c.get("user").id);
    const items = await tenant.inventoryService.list({
      query: query.query || undefined,
      category: query.category || undefined,
      location:
        (query.location as "fridge" | "freezer" | "pantry") || undefined,
      status:
        (query.status as "active" | "low" | "consumed" | "discarded") ||
        undefined,
      expiringWithinDays:
        query.expiringWithinDays !== undefined
          ? Number(query.expiringWithinDays)
          : undefined,
    });
    return c.json({ items });
  });

  app.post("/api/v1/inventory", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const item = await tenant.inventoryService.create(body);
    return c.json({ item }, 201);
  });

  app.patch("/api/v1/inventory/:id", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const item = await tenant.inventoryService.update(c.req.param("id"), body);
    return c.json({ item });
  });

  app.delete("/api/v1/inventory/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    await tenant.inventoryService.delete(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.get("/api/v1/shopping-list", async (c) => {
    const query = c.req.query();
    const tenant = buildTenantServices(c.get("user").id);
    const items = await tenant.shoppingListService.list({
      status:
        (query.status as "pending" | "purchased" | "cancelled") || undefined,
      query: query.query || undefined,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
    });
    return c.json({ items });
  });

  app.post("/api/v1/shopping-list", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.shoppingListService.add(body, "user");
    return c.json(result, result.merged ? 200 : 201);
  });

  app.post("/api/v1/shopping-list/clear-purchased", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.shoppingListService.clearPurchased();
    return c.json(result);
  });

  app.patch("/api/v1/shopping-list/:id", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const item = await tenant.shoppingListService.update(
      c.req.param("id"),
      body,
    );
    return c.json({ item });
  });

  app.delete("/api/v1/shopping-list/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    await tenant.shoppingListService.remove(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.get("/api/v1/profile", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const profile = await tenant.profileService.get();
    return c.json({ profile });
  });

  app.put("/api/v1/profile", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const profile = await tenant.profileService.update(body);
    return c.json({ profile });
  });

  app.get("/api/v1/meal-logs", async (c) => {
    const query = c.req.query();
    const tenant = buildTenantServices(c.get("user").id);
    const logs = await tenant.mealLogService.listRecent({
      days: query.days !== undefined ? Number(query.days) : undefined,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
    });
    return c.json({ logs });
  });

  app.post("/api/v1/meal-logs", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const log = await tenant.mealLogService.create(body, "user");
    return c.json({ log }, 201);
  });

  app.delete("/api/v1/meal-logs/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    await tenant.mealLogService.delete(c.req.param("id"));
    return c.json({ deleted: true });
  });

  const streamSequencedRunEventsToSse = (
    c: Context,
    params: {
      afterSeq: number;
      initialHistory: SequencedConversationEvent[];
      bufferedLive: SequencedConversationEvent[];
      attachLiveHandler: (
        handler: (ev: SequencedConversationEvent) => void,
      ) => void;
      unsubscribe: () => Promise<void>;
    },
  ) => {
    const streamAbortController = new AbortController();
    activeSseControllers.add(streamAbortController);

    return streamSSE(c, async (stream) => {
      let streamAborted = false;
      let terminalEnqueued = false;
      let writeChain: Promise<void> = Promise.resolve();
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const deliveredSeqs = new Set<number>();

      const abortLocalStream = () => {
        if (streamAborted) return;
        streamAborted = true;
        resolveDone();
      };

      const finishLocalStream = () => {
        terminalEnqueued = true;
        resolveDone();
      };

      const enqueueWrite = (fn: () => Promise<unknown>) => {
        writeChain = writeChain
          .then(async () => {
            if (streamAborted || stream.aborted) return;
            await fn();
          })
          .catch(() => {
            abortLocalStream();
          });
      };

      const emitEntry = (entry: SequencedConversationEvent) => {
        if (terminalEnqueued || streamAborted) {
          return;
        }
        if (entry.seq <= params.afterSeq || deliveredSeqs.has(entry.seq)) {
          return;
        }
        deliveredSeqs.add(entry.seq);
        enqueueWrite(() =>
          stream.writeSSE({
            id: String(entry.seq),
            event: entry.event.type,
            data: JSON.stringify(entry.event),
          }),
        );
        if (isTerminalAgentEventType(entry.event.type)) {
          finishLocalStream();
        }
      };

      const keepaliveTimer = setInterval(() => {
        if (!terminalEnqueued && !streamAborted) {
          enqueueWrite(() => stream.write(": ping\n\n"));
        }
      }, sseKeepaliveMs);
      keepaliveTimer.unref?.();

      if (c.req.raw.signal.aborted || streamAbortController.signal.aborted) {
        abortLocalStream();
      } else {
        c.req.raw.signal.addEventListener("abort", abortLocalStream, {
          once: true,
        });
        streamAbortController.signal.addEventListener(
          "abort",
          abortLocalStream,
          { once: true },
        );
      }
      stream.onAbort(abortLocalStream);

      try {
        const sortedHistory = [...params.initialHistory].sort(
          (a, b) => a.seq - b.seq,
        );
        for (const entry of sortedHistory) {
          if (terminalEnqueued || streamAborted) break;
          emitEntry(entry);
        }

        const sortedBuffered = [...params.bufferedLive].sort(
          (a, b) => a.seq - b.seq,
        );
        for (const entry of sortedBuffered) {
          if (terminalEnqueued || streamAborted) break;
          emitEntry(entry);
        }

        if (!terminalEnqueued && !streamAborted) {
          params.attachLiveHandler(emitEntry);
          await donePromise;
        }
        await writeChain;
      } finally {
        clearInterval(keepaliveTimer);
        streamAborted = true;
        await params.unsubscribe().catch(() => {});
        c.req.raw.signal.removeEventListener("abort", abortLocalStream);
        streamAbortController.signal.removeEventListener(
          "abort",
          abortLocalStream,
        );
        activeSseControllers.delete(streamAbortController);
      }
    });
  };

  app.get("/api/v1/conversations", async (c) => {
    const user = c.get("user");
    const query = c.req.query();
    const tenant = buildTenantServices(user.id);
    const [conversations, activeConversationIds] = await Promise.all([
      tenant.conversationService.listConversations({
        includeArchived: query.includeArchived === "true" ? true : undefined,
        archivedOnly: query.archivedOnly === "true" ? true : undefined,
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
      }),
      coordinator.getActiveConversationIds(user.id),
    ]);
    return c.json({ conversations, activeConversationIds });
  });

  app.post("/api/v1/conversations", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const tenant = buildTenantServices(c.get("user").id);
    const created = await tenant.conversationService.createConversation(body);
    return c.json(created, 201);
  });

  app.get("/api/v1/conversations/:id", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const tenant = buildTenantServices(user.id);
    const [detail, activeRun] = await Promise.all([
      tenant.conversationService.getConversationDetail(conversationId),
      coordinator.getActiveRunView(user.id, conversationId),
    ]);
    return c.json({ ...detail, activeRun });
  });

  app.patch("/api/v1/conversations/:id", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const conversation = await tenant.conversationService.updateConversation(
      c.req.param("id"),
      body,
    );
    return c.json({ conversation });
  });

  app.delete("/api/v1/conversations/:id", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    if (await coordinator.isConversationRunning(user.id, conversationId)) {
      throw new AppError({
        code: "CONVERSATION_BUSY",
        message: "当前会话正在生成回复，请先停止生成后再删除。",
        statusCode: 409,
        retryable: true,
      });
    }
    const tenant = buildTenantServices(user.id);
    await tenant.conversationService.deleteConversation(conversationId);
    return c.json({ deleted: true });
  });

  app.patch("/api/v1/conversations/:id/working-context", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const workingContext = await tenant.conversationService.patchWorkingContext(
      c.req.param("id"),
      body,
    );
    return c.json({ workingContext });
  });

  app.post("/api/v1/conversations/:id/messages", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const rawBody = await c.req.json();
    const { content } = SendMessageInputSchema.parse(rawBody);

    const tenant = buildTenantServices(user.id);
    const existingConv =
      await tenant.repos.conversations.findConversationById(conversationId);
    if (!existingConv) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }

    const { runId, startedAt } = await coordinator.acquireRun({
      userId: user.id,
      conversationId,
    });

    let freeze;
    try {
      freeze = await creditService.freezeForChat(user.id, runId);
    } catch (err) {
      await coordinator.releaseRun(user.id, conversationId, runId).catch(
        () => {},
      );
      throw err;
    }

    const bufferedLive: SequencedConversationEvent[] = [];
    let liveHandler: ((entry: SequencedConversationEvent) => void) | null =
      null;
    let unsubscribe: () => Promise<void>;
    try {
      unsubscribe = await pubSub.subscribe(
        convEventsChannel(runId),
        (rawMsg) => {
          const parsed = parseSequencedEventRaw(rawMsg);
          if (!parsed) return;
          if (liveHandler) {
            liveHandler(parsed);
          } else {
            bufferedLive.push(parsed);
          }
        },
      );
    } catch (err) {
      await coordinator.releaseRun(user.id, conversationId, runId).catch(
        () => {},
      );
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "conversation_run",
          referenceId: runId,
          reason: "对话事件通道订阅失败退还额度",
        })
        .catch(() => {});
      throw err;
    }

    const trace = getTraceContext();
    const command: ConversationCommandEvent = {
      commandId: ids.nextId("cmd"),
      runId,
      traceId: trace?.traceId ?? ids.nextId("trc"),
      requestId: trace?.requestId ?? ids.nextId("req"),
      userId: user.id,
      conversationId,
      content,
      creditReservationId: freeze.reservationId,
      createdAt: startedAt,
    };

    try {
      await eventBus.publish(
        KAFKA_TOPICS.CONVERSATION_COMMANDS,
        conversationId,
        command,
        {
          "x-trace-id": command.traceId,
          "x-request-id": command.requestId,
          "x-user-id": user.id,
        },
      );
    } catch (err) {
      await unsubscribe().catch(() => {});
      await coordinator.releaseRun(user.id, conversationId, runId).catch(
        () => {},
      );
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "conversation_run",
          referenceId: runId,
          reason: "对话指令投递 Kafka 失败退还额度",
        })
        .catch(() => {});

      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "对话指令入队失败，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    }

    const rawHistory = await pubSub.readRunEvents(runId, 0, -1);
    const initialHistory = rawHistory
      .map(parseSequencedEventRaw)
      .filter((e): e is SequencedConversationEvent => e !== null);

    return streamSequencedRunEventsToSse(c, {
      afterSeq: 0,
      initialHistory,
      bufferedLive,
      attachLiveHandler: (handler) => {
        liveHandler = handler;
      },
      unsubscribe,
    });
  });

  app.get("/api/v1/conversations/:id/stream", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const tenant = buildTenantServices(user.id);
    const existingConv =
      await tenant.repos.conversations.findConversationById(conversationId);
    if (!existingConv) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }

    const rawActive = await conversationRunStore.getActiveConversation(
      user.id,
      conversationId,
    );
    const parsedActive = rawActive ? parseActiveConvValue(rawActive) : null;
    if (!parsedActive) {
      return c.body(null, 204);
    }

    const rawAfterSeq =
      c.req.query("afterSeq") ?? c.req.header("last-event-id") ?? "0";
    const parsedSeq = Number(rawAfterSeq);
    const afterSeq =
      Number.isFinite(parsedSeq) && parsedSeq >= 0 ? Math.floor(parsedSeq) : 0;

    // Race-free ordering: SUBSCRIBE conv:events:<runId> FIRST, THEN readRunEvents(runId)
    const bufferedLive: SequencedConversationEvent[] = [];
    let liveHandler: ((entry: SequencedConversationEvent) => void) | null =
      null;
    const unsubscribe = await pubSub.subscribe(
      convEventsChannel(parsedActive.runId),
      (rawMsg) => {
        const parsed = parseSequencedEventRaw(rawMsg);
        if (!parsed) return;
        if (liveHandler) {
          liveHandler(parsed);
        } else {
          bufferedLive.push(parsed);
        }
      },
    );

    let rawHistory: string[];
    try {
      rawHistory = await pubSub.readRunEvents(parsedActive.runId, 0, -1);
    } catch (err) {
      await unsubscribe().catch(() => {});
      throw err;
    }

    const initialHistory = rawHistory
      .map(parseSequencedEventRaw)
      .filter((e): e is SequencedConversationEvent => e !== null);

    let historyMaxSeq = 0;
    let historyTerminal = false;
    for (const entry of initialHistory) {
      if (entry.seq > historyMaxSeq) historyMaxSeq = entry.seq;
      if (isTerminalAgentEventType(entry.event.type)) {
        historyTerminal = true;
      }
    }

    const isRunTerminal =
      historyTerminal ||
      (parsedActive.status !== undefined && parsedActive.status !== "running");

    if (
      isRunTerminal &&
      historyMaxSeq <= afterSeq &&
      bufferedLive.every((e) => e.seq <= afterSeq)
    ) {
      await unsubscribe().catch(() => {});
      return c.body(null, 204);
    }

    return streamSequencedRunEventsToSse(c, {
      afterSeq,
      initialHistory,
      bufferedLive,
      attachLiveHandler: (handler) => {
        liveHandler = handler;
      },
      unsubscribe,
    });
  });

  app.post("/api/v1/conversations/:id/cancel", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const tenant = buildTenantServices(user.id);
    const existingConv =
      await tenant.repos.conversations.findConversationById(conversationId);
    if (!existingConv) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }
    const cancelled = await coordinator.cancelRun(user.id, conversationId);
    return c.json({ cancelled, conversationId });
  });

  app.post("/api/v1/pending-actions/:id/decision", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const output = await tenant.pendingActionService.decide(
      c.req.param("id"),
      body,
    );
    return c.json(output);
  });

  app.get("/api/v1/settings/reminders", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const settings = await tenant.reminderService.getSettingsView();
    return c.json({ settings });
  });

  app.put("/api/v1/settings/reminders", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const settings = await tenant.reminderService.updateSettings(body);
    return c.json({ settings });
  });

  app.post("/api/v1/settings/reminders/test", async (c) => {
    const user = c.get("user");
    await enforceRateLimit(
      `reminder_test:${user.id}`,
      reminderTestRateLimitCfg,
    );
    const tenant = buildTenantServices(user.id);
    const result = await tenant.reminderService.sendTestReminder();
    return c.json(result);
  });

  app.get("/api/v1/privacy/receipts", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const stats = await tenant.intakeService.getReceiptStorageStats();
    return c.json({ stats });
  });

  app.post("/api/v1/privacy/receipts/purge", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.intakeService.purgeReceiptImages(body);
    return c.json(result);
  });

  if (options.webDistDir) {
    mountStaticWebDist(app, options.webDistDir);
  }

  let closePromise: Promise<void> | null = null;
  const closeResources = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      for (const controller of activeSseControllers) {
        controller.abort();
      }
      webhookSecretCache.clear();
      if (unsubscribeWebhookInvalidation) {
        await unsubscribeWebhookInvalidation().catch(() => {});
        unsubscribeWebhookInvalidation = null;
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
    systemSecretStore,
    objectStorage,
    eventBus,
    distributedLock,
    rateLimiter,
    idempotencyStore,
    pubSub,
    hasSecretsMasterKey: secretCipher.hasCurrentMasterKey(),
    logSink,
    ready,
    beginShutdown,
    close: closeResources,
  };
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function mountStaticWebDist(
  app: Hono<{ Variables: { user: UserAccount } }>,
  webDistDir: string,
): void {
  const distRoot = path.resolve(webDistDir);

  app.get("*", (c) => {
    const reqPath = c.req.path;
    if (reqPath === "/api" || reqPath.startsWith("/api/")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: `未找到接口路径: ${reqPath}`,
            retryable: false,
          },
        },
        404,
      );
    }

    if (
      /(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(reqPath) ||
      /%2e%2e|%5c|%00|\0|\\/i.test(c.req.url)
    ) {
      throw new AppError({
        code: "PATH_TRAVERSAL_BLOCKED",
        message: "非法静态资源路径。",
        statusCode: 403,
      });
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(reqPath);
    } catch {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "静态资源路径编码无效。",
        statusCode: 400,
      });
    }

    if (
      decodedPath.includes("..") ||
      decodedPath.includes("\\") ||
      decodedPath.includes("\0")
    ) {
      throw new AppError({
        code: "PATH_TRAVERSAL_BLOCKED",
        message: "非法静态资源路径。",
        statusCode: 403,
      });
    }

    if (!fs.existsSync(distRoot)) {
      return c.text("Web UI not built.", 404);
    }
    const realDistRoot = fs.realpathSync(distRoot);

    const relPath =
      decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const candidate = path.resolve(distRoot, relPath);
    if (
      candidate !== distRoot &&
      !candidate.startsWith(`${distRoot}${path.sep}`)
    ) {
      throw new AppError({
        code: "PATH_TRAVERSAL_BLOCKED",
        message: "非法静态资源路径。",
        statusCode: 403,
      });
    }

    let fileToServe: string | null = null;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const realCandidate = fs.realpathSync(candidate);
      if (
        realCandidate !== realDistRoot &&
        !realCandidate.startsWith(`${realDistRoot}${path.sep}`)
      ) {
        throw new AppError({
          code: "PATH_TRAVERSAL_BLOCKED",
          message: "非法静态资源路径。",
          statusCode: 403,
        });
      }
      fileToServe = realCandidate;
    } else if (!relPath.startsWith("assets/")) {
      const indexFile = path.join(realDistRoot, "index.html");
      if (fs.existsSync(indexFile) && fs.statSync(indexFile).isFile()) {
        fileToServe = indexFile;
      }
    }

    if (!fileToServe) {
      return c.text("Not Found", 404);
    }

    const ext = path.extname(fileToServe).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const cacheControl = relPath.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache";
    const body = fs.readFileSync(fileToServe);

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
      },
    });
  });
}
