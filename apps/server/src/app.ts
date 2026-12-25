import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { ZodError } from "zod";
import {
  CreateIntakeDraftFromImageMetaSchema,
  MAX_RECEIPT_IMAGES_PER_DRAFT,
  PROTOCOL_VERSION,
  SendMessageInputSchema,
  type UserAccount,
} from "@agent-meal/protocol";
import {
  AdminService,
  AppError,
  AuthService,
  ProviderSettingsService,
  QuotaService,
  SESSION_TTL_SECONDS,
  redact,
  type AuditRepository,
  type Clock,
  type CompactionConfig,
  type IdGenerator,
  type QuotaReservation,
  type StoredWebhookSecrets,
  type VisionIntakeProvider,
  type WebhookSender,
} from "@agent-meal/core";
import {
  ScryptPasswordHasher,
  SecretEnvelopeCipher,
  SecretMemoryCache,
  SqliteControlRepository,
  SqliteDatabase,
  SqliteSystemSecretStore,
  SqliteUserWebhookSecretStore,
  detectImageMimeFromMagicBytes,
  type PiAgentRuntimeOptions,
} from "@agent-meal/adapters";
import {
  isHttpsRequest,
  resolveClientIp,
  SlidingWindowRateLimiter,
  type RateLimitConfig,
} from "./rate-limit.js";
import { RotatingFileLogSink, type LogSink } from "./rotating-log-sink.js";
import {
  ConversationRunManager,
  type ManagedConversationRun,
} from "./conversation-run-manager.js";
import { TenantScopeManager } from "./tenant-scope.js";

export const SESSION_COOKIE_NAME = "agentmeal_session";
export const DEFAULT_JSON_BODY_LIMIT_BYTES = 1 * 1024 * 1024; // 1MB
export const DEFAULT_UPLOAD_BODY_LIMIT_BYTES = 11 * 1024 * 1024; // 11MB
export const DEFAULT_SSE_KEEPALIVE_MS = 20_000;
const MAX_RECEIPT_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB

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

export interface CreateServerAppOptions {
  dataDir: string;
  webDistDir?: string;
  trustProxy?: boolean;
  quotaTimeZone?: string;
  chatTimeoutMs?: number;
  visionTimeoutMs?: number;
  summarizerTimeoutMs?: number;
  sseKeepaliveMs?: number;
  maxConcurrentRunsPerUser?: number;
  completedRunRetentionMs?: number;
  jsonBodyLimitBytes?: number;
  uploadBodyLimitBytes?: number;
  receiptRetentionDays?: number | null;
  maxUserReceiptBytes?: number;
  auditRetentionDays?: number | null;
  secretsMasterKey?: string | null;
  previousSecretsMasterKeys?: string | string[] | null;
  authRateLimit?: Partial<RateLimitConfig>;
  reminderTestRateLimit?: Partial<RateLimitConfig>;
  bootstrapAdmin?: { username: string; password: string };
  visionProvider?: VisionIntakeProvider;
  webhookSender?: WebhookSender;
  piStreamFn?: PiAgentRuntimeOptions["streamFn"];
  summarizerStreamFn?: PiAgentRuntimeOptions["streamFn"];
  compactionConfig?: Partial<CompactionConfig>;
  clock?: Clock;
  ids?: IdGenerator;
  logSink?: LogSink;
}

export interface ServerAppContext {
  app: Hono<{ Variables: { user: UserAccount } }>;
  sqlite: SqliteDatabase;
  controlRepo: SqliteControlRepository;
  authService: AuthService;
  adminService: AdminService;
  tenantScope: TenantScopeManager;
  hasSecretsMasterKey: boolean;
  logSink: LogSink;
  ready: Promise<void>;
  runMaintenanceSweep: () => Promise<{
    skippedReentry: boolean;
    purgedSessions: number;
    expiredPendingActions: number;
    purgedReceipts: number;
    purgedOrphanReceipts: number;
    prunedAuditEvents: number;
    prunedAdminAudits: number;
    prunedQuotaRows: number;
    remindersSent: number;
  }>;
  beginShutdown: (graceMs?: number) => Promise<void>;
  close: () => void;
}

function extractSessionToken(headers: Headers): string | null {
  const authHeader = headers.get("authorization");
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (bearer) return bearer;
  }

  const cookieHeader = headers.get("cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    if (part.slice(0, eqIdx).trim() === SESSION_COOKIE_NAME) {
      return part.slice(eqIdx + 1).trim() || null;
    }
  }
  return null;
}

function buildSessionCookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function buildClearSessionCookieHeader(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function createServerApp(
  options: CreateServerAppOptions,
): ServerAppContext {
  const trustProxy =
    options.trustProxy ?? process.env.AGENTMEAL_TRUST_PROXY === "1";

  const clock: Clock = options.clock ?? { now: () => new Date() };
  const ids: IdGenerator = options.ids ?? {
    nextId: (prefix = "id") =>
      `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
  };
  const logSink: LogSink =
    options.logSink ?? new RotatingFileLogSink(options.dataDir);

  const dbPath = path.resolve(options.dataDir, "agentmeal.db");
  const sqlite = new SqliteDatabase(dbPath);
  const controlRepo = new SqliteControlRepository(sqlite);
  const passwordHasher = new ScryptPasswordHasher();

  const secretCipher = new SecretEnvelopeCipher({
    masterKey: options.secretsMasterKey,
    previousMasterKeys: options.previousSecretsMasterKeys,
  });
  const sharedSecretStore = new SqliteSystemSecretStore(sqlite, secretCipher, {
    allowEnvFallback: true,
  });
  const userWebhookSecretCache =
    new SecretMemoryCache<StoredWebhookSecrets | null>();

  const adminAuditAdapter: AuditRepository = {
    append: (event) => controlRepo.appendAdminAudit(event),
    listRecent: (limit) => controlRepo.listRecentAdminAudits(limit),
  };

  const sharedProviderSettingsService = new ProviderSettingsService(
    sharedSecretStore,
    adminAuditAdapter,
    clock,
    ids,
    sqlite,
  );

  const envMaxReceiptBytesRaw =
    process.env.AGENTMEAL_MAX_USER_RECEIPT_BYTES?.trim();
  const envMaxReceiptBytes =
    envMaxReceiptBytesRaw &&
    Number.isFinite(Number(envMaxReceiptBytesRaw)) &&
    Number(envMaxReceiptBytesRaw) > 0
      ? Math.floor(Number(envMaxReceiptBytesRaw))
      : undefined;
  const maxUserReceiptBytes =
    options.maxUserReceiptBytes ?? envMaxReceiptBytes;

  const tenantScope = new TenantScopeManager({
    dataDir: options.dataDir,
    sqlite,
    sharedSecretStore,
    createWebhookSecretStore: (userId) =>
      new SqliteUserWebhookSecretStore(
        sqlite,
        userId,
        secretCipher,
        userWebhookSecretCache,
      ),
    visionProvider: options.visionProvider,
    piStreamFn: options.piStreamFn,
    summarizerStreamFn: options.summarizerStreamFn,
    chatTimeoutMs: options.chatTimeoutMs,
    visionTimeoutMs: options.visionTimeoutMs,
    summarizerTimeoutMs: options.summarizerTimeoutMs,
    compactionConfig: options.compactionConfig,
    webhookSender: options.webhookSender,
    maxUserReceiptBytes,
    clock,
    ids,
  });

  const authService = new AuthService(
    controlRepo,
    sqlite,
    passwordHasher,
    clock,
    ids,
  );
  const quotaService = new QuotaService(controlRepo, sqlite, clock, {
    timeZone: options.quotaTimeZone ?? process.env.AGENTMEAL_TIMEZONE,
    onTimezoneFallback: (invalidRaw) => {
      logSink.write({
        level: "warn",
        timestamp: clock.now().toISOString(),
        code: "INVALID_TIMEZONE_FALLBACK",
        message: `AGENTMEAL_TIMEZONE 配置无效，已安全回退为 UTC`,
        details: { raw: invalidRaw },
      });
    },
  });
  const adminService = new AdminService(
    controlRepo,
    sqlite,
    sharedProviderSettingsService,
    clock,
    ids,
    (disabledUserId) => {
      userWebhookSecretCache.delete(disabledUserId);
    },
    quotaService.timeZone,
  );

  const ready: Promise<void> = options.bootstrapAdmin
    ? authService
        .ensureEnvAdmin(
          options.bootstrapAdmin.username,
          options.bootstrapAdmin.password,
        )
        .then(() => undefined)
    : Promise.resolve();

  const authRateLimiter = new SlidingWindowRateLimiter(options.authRateLimit);
  const reminderTestRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: 5,
    windowMs: 60_000,
    ...(options.reminderTestRateLimit ?? {}),
  });
  const jsonBodyLimitBytes =
    options.jsonBodyLimitBytes ?? DEFAULT_JSON_BODY_LIMIT_BYTES;
  const uploadBodyLimitBytes =
    options.uploadBodyLimitBytes ?? DEFAULT_UPLOAD_BODY_LIMIT_BYTES;
  const sseKeepaliveMs = Math.max(
    50,
    options.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS,
  );
  let draining = false;
  let closed = false;
  const activeSseControllers = new Set<AbortController>();
  const runManager = new ConversationRunManager({
    tenantScope,
    quotaService,
    clock,
    ids,
    logSink,
    hasCustomPiStreamFn: Boolean(options.piStreamFn),
    maxConcurrentRunsPerUser: options.maxConcurrentRunsPerUser,
    completedRunRetentionMs: options.completedRunRetentionMs,
  });

  const app = new Hono<{ Variables: { user: UserAccount } }>();

  const applySecurityHeaders = (res: Response | undefined) => {
    if (!res) return;
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("X-Frame-Options", "DENY");
    res.headers.set("Referrer-Policy", "same-origin");
    res.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  };

  // Global security response headers & await async bootstrapAdmin readiness
  app.use("*", async (c, next) => {
    await ready;
    await next();
    applySecurityHeaders(c.res);
  });

  // HTTP request body hard limits (1MB JSON default, 11MB receipt upload)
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
  const uploadLimiter = bodyLimit({
    maxSize: uploadBodyLimitBytes,
    onError: (c) =>
      c.json(
        new AppError({
          code: "PAYLOAD_TOO_LARGE",
          message: "上传请求体超过 11MB 大小限制。",
          statusCode: 413,
        }).toApiError(),
        413,
      ),
  });
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/v1/intake-drafts/from-image") {
      return uploadLimiter(c, next);
    }
    return jsonLimiter(c, next);
  });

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
        const host = forwardedHost || c.req.header("host")?.trim() || reqUrl.host;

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

  app.onError((err, c) => {
    if (err instanceof AppError) {
      logSink.write({
        level: "warn",
        timestamp: clock.now().toISOString(),
        path: c.req.path,
        code: err.code,
        message: err.message,
        details: err.details,
      });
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
      logSink.write({
        level: "warn",
        timestamp: clock.now().toISOString(),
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
    logSink.write({
      level: "error",
      timestamp: clock.now().toISOString(),
      path: c.req.path,
      code: appErr.code,
      error: redact(err),
    });
    return c.json(appErr.toApiError(), 500);
  });

  // Public health & auth endpoints
  app.get("/api/v1/health", (c) =>
    c.json({ status: "ok", version: PROTOCOL_VERSION }),
  );

  app.get("/api/v1/auth/status", (c) => {
    const token = extractSessionToken(c.req.raw.headers);
    return c.json(authService.getAuthStatus(token));
  });

  app.post("/api/v1/auth/bootstrap", async (c) => {
    const ip = resolveClientIp(c.req.raw.headers, trustProxy);
    authRateLimiter.consume(`bootstrap:${ip}`, clock.now().getTime());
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
    authRateLimiter.consume(`register:${ip}`, clock.now().getTime());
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
    const nowMs = clock.now().getTime();
    authRateLimiter.consume(`login_ip:${ip}`, nowMs);
    const body = (await c.req.json()) as { username?: unknown };
    if (typeof body.username === "string" && body.username.trim().length > 0) {
      authRateLimiter.consume(
        `login_user:${body.username.trim().toLowerCase()}`,
        nowMs,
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

  app.post("/api/v1/auth/logout", (c) => {
    const token = extractSessionToken(c.req.raw.headers);
    authService.logout(token);
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildClearSessionCookieHeader(secure));
    return c.json({
      authenticated: false,
      bootstrapRequired: authService.isBootstrapRequired(),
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
    const user = token ? authService.verifySession(token) : null;
    if (!user) {
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "请先登录后再访问。",
        statusCode: 401,
      });
    }

    c.set("user", user);
    await next();
  });

  // Admin control-plane routes (role === "admin" strictly enforced in AdminService)
  app.get("/api/v1/admin/overview", (c) => {
    const overview = adminService.getOverview(c.get("user"));
    return c.json({ overview });
  });

  app.get("/api/v1/admin/invites", (c) => {
    const invites = adminService.listInvites(c.get("user"));
    return c.json({ invites });
  });

  app.post("/api/v1/admin/invites", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const invite = adminService.createInvite(
      c.get("user"),
      body as { maxUses: number; expiresInDays?: number | null; note?: string | null },
    );
    return c.json({ invite }, 201);
  });

  app.delete("/api/v1/admin/invites/:id", (c) => {
    const invite = adminService.revokeInvite(c.get("user"), c.req.param("id"));
    return c.json({ invite });
  });

  app.get("/api/v1/admin/users", (c) => {
    const users = adminService.listUsers(c.get("user"));
    return c.json({ users });
  });

  app.patch("/api/v1/admin/users/:id", async (c) => {
    const body = await c.req.json();
    const user = adminService.updateUser(
      c.get("user"),
      c.req.param("id"),
      body,
    );
    if (user.status === "disabled") {
      runManager.cancelAllForUser(user.id);
    }
    return c.json({ user });
  });

  app.get("/api/v1/admin/settings/shared-provider", (c) => {
    const settings = adminService.getSharedProviderSettings(c.get("user"));
    return c.json({ settings });
  });

  app.put("/api/v1/admin/settings/shared-provider", async (c) => {
    const body = await c.req.json();
    const settings = adminService.updateSharedProviderSettings(
      c.get("user"),
      body,
    );
    return c.json({ settings });
  });

  // Tenant-scoped business routes
  app.post("/api/v1/intake-drafts/from-image", async (c) => {
    const user = c.get("user");
    const formData = await c.req.formData();
    const uploadedFiles: File[] = [];
    for (const entry of formData.getAll("files")) {
      if (entry instanceof File) uploadedFiles.push(entry);
    }
    for (const entry of formData.getAll("file")) {
      if (entry instanceof File) uploadedFiles.push(entry);
    }

    if (uploadedFiles.length === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "缺少图片字段 file 或 files。",
        statusCode: 400,
      });
    }
    if (uploadedFiles.length > MAX_RECEIPT_IMAGES_PER_DRAFT) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: `单次最多合并 ${MAX_RECEIPT_IMAGES_PER_DRAFT} 张图片，请分批上传。`,
        statusCode: 400,
      });
    }

    const meta = CreateIntakeDraftFromImageMetaSchema.parse({
      sourceType: formData.get("sourceType") ?? undefined,
    });

    const images: Array<{ bytes: Uint8Array; declaredMimeType?: string }> = [];
    let totalBytes = 0;
    for (const file of uploadedFiles) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength === 0) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "上传的图片文件为空。",
          statusCode: 400,
        });
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_RECEIPT_IMAGE_BYTES) {
        throw new AppError({
          code: "PAYLOAD_TOO_LARGE",
          message:
            uploadedFiles.length > 1
              ? "单次合并上传的图片总大小超过 10MB 限制，请减少图片数量或压缩后重试。"
              : "上传图片超过 10MB 限制。",
          statusCode: 413,
        });
      }
      if (!detectImageMimeFromMagicBytes(bytes)) {
        throw new AppError({
          code: "UNSUPPORTED_MEDIA_TYPE",
          message: "仅支持 JPEG、PNG 或 WebP 格式的图片文件。",
          statusCode: 415,
        });
      }
      images.push({
        bytes,
        declaredMimeType: file.type || undefined,
      });
    }

    const draft = await tenantScope.withTenant(user.id, async (tenant) => {
      if (!options.visionProvider && !tenant.hasSharedApiKey()) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "管理员尚未配置模型服务，请联系管理员在管理后台完成配置。",
          statusCode: 400,
        });
      }

      const reservation: QuotaReservation = quotaService.reserveSharedQuota(
        user,
        "vision",
      );

      try {
        const created = await tenant.intakeService.createDraftFromImages({
          images,
          sourceType: meta.sourceType,
          signal: c.req.raw.signal,
        });
        if (created.status === "failed") {
          quotaService.refundSharedQuota(reservation);
          logSink.write({
            level: "info",
            timestamp: clock.now().toISOString(),
            path: c.req.path,
            code: "QUOTA_REFUNDED",
            message: "小票识别未产出有效草稿，已回滚本次共享视觉配额。",
            details: { userId: user.id, kind: "vision" },
          });
        } else if (created.cacheHit === true) {
          quotaService.refundSharedQuota(reservation);
          logSink.write({
            level: "info",
            timestamp: clock.now().toISOString(),
            path: c.req.path,
            code: "QUOTA_REFUNDED",
            message: "小票命中缓存复用，已退回本次共享视觉配额。",
            details: {
              userId: user.id,
              kind: "vision",
              reason: "receipt_cache_hit",
              draftId: created.id,
            },
          });
        }
        return created;
      } catch (err) {
        quotaService.refundSharedQuota(reservation);
        logSink.write({
          level: "info",
          timestamp: clock.now().toISOString(),
          path: c.req.path,
          code: "QUOTA_REFUNDED",
          message: "小票识别上游失败或超时，已回滚本次共享视觉配额。",
          details: { userId: user.id, kind: "vision" },
        });
        throw err;
      }
    });

    return c.json({ draft }, 201);
  });

  app.get("/api/v1/intake-drafts/:id", async (c) => {
    const draft = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.intakeService.getDraft(c.req.param("id")),
    );
    return c.json({ draft });
  });

  app.post("/api/v1/intake-drafts/:id/confirm", async (c) => {
    const body = await c.req.json();
    const result = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.intakeService.confirmDraft(c.req.param("id"), body),
    );
    return c.json(result);
  });

  app.get("/api/v1/inventory", async (c) => {
    const query = c.req.query();
    const items = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.inventoryService.list({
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
      }),
    );
    return c.json({ items });
  });

  app.post("/api/v1/inventory", async (c) => {
    const body = await c.req.json();
    const item = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.inventoryService.create(body),
    );
    return c.json({ item }, 201);
  });

  app.patch("/api/v1/inventory/:id", async (c) => {
    const body = await c.req.json();
    const item = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.inventoryService.update(c.req.param("id"), body),
    );
    return c.json({ item });
  });

  app.delete("/api/v1/inventory/:id", async (c) => {
    await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.inventoryService.delete(c.req.param("id")),
    );
    return c.json({ deleted: true });
  });

  app.get("/api/v1/shopping-list", async (c) => {
    const query = c.req.query();
    const items = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.shoppingListService.list({
        status:
          (query.status as "pending" | "purchased" | "cancelled") || undefined,
        query: query.query || undefined,
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
      }),
    );
    return c.json({ items });
  });

  app.post("/api/v1/shopping-list", async (c) => {
    const body = await c.req.json();
    const result = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.shoppingListService.add(body, "user"),
    );
    return c.json(result, result.merged ? 200 : 201);
  });

  app.post("/api/v1/shopping-list/clear-purchased", async (c) => {
    const result = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.shoppingListService.clearPurchased(),
    );
    return c.json(result);
  });

  app.patch("/api/v1/shopping-list/:id", async (c) => {
    const body = await c.req.json();
    const item = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.shoppingListService.update(c.req.param("id"), body),
    );
    return c.json({ item });
  });

  app.delete("/api/v1/shopping-list/:id", async (c) => {
    await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.shoppingListService.remove(c.req.param("id")),
    );
    return c.json({ deleted: true });
  });

  app.get("/api/v1/profile", async (c) => {
    const profile = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.profileService.get(),
    );
    return c.json({ profile });
  });

  app.put("/api/v1/profile", async (c) => {
    const body = await c.req.json();
    const profile = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.profileService.update(body),
    );
    return c.json({ profile });
  });

  app.get("/api/v1/meal-logs", async (c) => {
    const query = c.req.query();
    const logs = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.mealLogService.listRecent({
        days: query.days !== undefined ? Number(query.days) : undefined,
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
      }),
    );
    return c.json({ logs });
  });

  app.post("/api/v1/meal-logs", async (c) => {
    const body = await c.req.json();
    const log = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.mealLogService.create(body, "user"),
    );
    return c.json({ log }, 201);
  });

  app.delete("/api/v1/meal-logs/:id", async (c) => {
    await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.mealLogService.delete(c.req.param("id")),
    );
    return c.json({ deleted: true });
  });

  const pipeRunToSse = (
    c: Context,
    run: ManagedConversationRun,
    afterSeq: number,
  ) => {
    const streamAbortController = new AbortController();
    activeSseControllers.add(streamAbortController);

    return streamSSE(c, async (stream) => {
      let streamClosed = false;
      let writeChain: Promise<void> = Promise.resolve();
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const closeLocalStream = () => {
        if (streamClosed) return;
        streamClosed = true;
        resolveDone();
      };

      const enqueueWrite = (fn: () => Promise<unknown>) => {
        writeChain = writeChain
          .then(async () => {
            if (streamClosed || stream.aborted) return;
            await fn();
          })
          .catch(() => {
            closeLocalStream();
          });
      };

      const keepaliveTimer = setInterval(() => {
        enqueueWrite(() => stream.write(": ping\n\n"));
      }, sseKeepaliveMs);
      keepaliveTimer.unref?.();

      if (c.req.raw.signal.aborted || streamAbortController.signal.aborted) {
        closeLocalStream();
      } else {
        c.req.raw.signal.addEventListener("abort", closeLocalStream, {
          once: true,
        });
        streamAbortController.signal.addEventListener(
          "abort",
          closeLocalStream,
          { once: true },
        );
      }
      stream.onAbort(closeLocalStream);

      const unsubscribe = runManager.subscribeRun(run, afterSeq, {
        onEvent: ({ seq, event }) => {
          enqueueWrite(() =>
            stream.writeSSE({
              id: String(seq),
              event: event.type,
              data: JSON.stringify(event),
            }),
          );
        },
        onEnd: () => {
          resolveDone();
        },
      });

      try {
        await donePromise;
        await writeChain;
      } finally {
        clearInterval(keepaliveTimer);
        streamClosed = true;
        unsubscribe();
        c.req.raw.signal.removeEventListener("abort", closeLocalStream);
        streamAbortController.signal.removeEventListener(
          "abort",
          closeLocalStream,
        );
        activeSseControllers.delete(streamAbortController);
      }
    });
  };

  app.get("/api/v1/conversations", async (c) => {
    const user = c.get("user");
    const query = c.req.query();
    const conversations = await tenantScope.withTenant(user.id, (tenant) =>
      tenant.conversationService.listConversations({
        includeArchived: query.includeArchived === "true" ? true : undefined,
        archivedOnly: query.archivedOnly === "true" ? true : undefined,
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
      }),
    );
    const activeConversationIds = runManager.getActiveConversationIds(user.id);
    return c.json({ conversations, activeConversationIds });
  });

  app.post("/api/v1/conversations", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const created = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.conversationService.createConversation(body),
    );
    return c.json(created, 201);
  });

  app.get("/api/v1/conversations/:id", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const detail = await tenantScope.withTenant(user.id, (tenant) =>
      tenant.conversationService.getConversationDetail(conversationId),
    );
    const activeRun = runManager.getActiveRunView(user.id, conversationId);
    return c.json({ ...detail, activeRun });
  });

  app.patch("/api/v1/conversations/:id", async (c) => {
    const body = await c.req.json();
    const conversation = await tenantScope.withTenant(
      c.get("user").id,
      (tenant) =>
        tenant.conversationService.updateConversation(c.req.param("id"), body),
    );
    return c.json({ conversation });
  });

  app.delete("/api/v1/conversations/:id", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    if (runManager.isConversationRunning(user.id, conversationId)) {
      throw new AppError({
        code: "CONVERSATION_BUSY",
        message: "当前会话正在生成回复，请先停止生成后再删除。",
        statusCode: 409,
        retryable: true,
      });
    }
    await tenantScope.withTenant(user.id, (tenant) => {
      if (tenant.agentService.isConversationBusy(conversationId)) {
        throw new AppError({
          code: "CONVERSATION_BUSY",
          message: "当前会话正在生成回复，请先停止生成后再删除。",
          statusCode: 409,
          retryable: true,
        });
      }
      return tenant.conversationService.deleteConversation(conversationId);
    });
    return c.json({ deleted: true });
  });

  app.patch("/api/v1/conversations/:id/working-context", async (c) => {
    const body = await c.req.json();
    const workingContext = await tenantScope.withTenant(
      c.get("user").id,
      (tenant) =>
        tenant.conversationService.patchWorkingContext(c.req.param("id"), body),
    );
    return c.json({ workingContext });
  });

  app.post("/api/v1/conversations/:id/messages", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const rawBody = await c.req.json();
    const { content } = SendMessageInputSchema.parse(rawBody);

    const run = runManager.startRun({
      user,
      conversationId,
      content,
      requestPath: c.req.path,
    });

    return pipeRunToSse(c, run, 0);
  });

  app.get("/api/v1/conversations/:id/stream", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    await tenantScope.withTenant(user.id, (tenant) =>
      tenant.conversationService.getConversationDetail(conversationId),
    );

    const run = runManager.getRun(user.id, conversationId);
    if (!run) {
      return c.body(null, 204);
    }

    const rawAfterSeq =
      c.req.query("afterSeq") ?? c.req.header("last-event-id") ?? "0";
    const parsedSeq = Number(rawAfterSeq);
    const afterSeq =
      Number.isFinite(parsedSeq) && parsedSeq >= 0 ? Math.floor(parsedSeq) : 0;

    if (run.status !== "running" && afterSeq >= run.seq) {
      return c.body(null, 204);
    }

    return pipeRunToSse(c, run, afterSeq);
  });

  app.post("/api/v1/conversations/:id/cancel", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    await tenantScope.withTenant(user.id, (tenant) =>
      tenant.conversationService.getConversationDetail(conversationId),
    );
    const cancelled = runManager.cancelRun(user.id, conversationId);
    return c.json({ cancelled, conversationId });
  });

  app.post("/api/v1/pending-actions/:id/decision", async (c) => {
    const body = await c.req.json();
    const output = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.pendingActionService.decide(c.req.param("id"), body),
    );
    return c.json(output);
  });

  app.get("/api/v1/settings/reminders", async (c) => {
    const settings = await tenantScope.withReminderService(
      c.get("user").id,
      (reminderService) => reminderService.getSettingsView(),
    );
    return c.json({ settings });
  });

  app.put("/api/v1/settings/reminders", async (c) => {
    const body = await c.req.json();
    const settings = await tenantScope.withReminderService(
      c.get("user").id,
      (reminderService) => reminderService.updateSettings(body),
    );
    return c.json({ settings });
  });

  app.post("/api/v1/settings/reminders/test", async (c) => {
    const user = c.get("user");
    reminderTestRateLimiter.consume(
      `reminder_test:${user.id}`,
      clock.now().getTime(),
    );
    const result = await tenantScope.withReminderService(
      user.id,
      (reminderService) => reminderService.sendTestReminder(),
    );
    return c.json(result);
  });

  // Read-only model availability & quota status (ADR 0025: ordinary users never configure model keys)
  app.get("/api/v1/settings/provider", async (c) => {
    const user = c.get("user");
    const hasSharedKey = sharedProviderSettingsService.getView().apiKeyConfigured;
    const quota = quotaService.getQuotaStatus({
      user,
      hasSharedKey,
    });
    return c.json({
      settings: {
        configured: hasSharedKey,
        quota,
      },
    });
  });

  app.get("/api/v1/privacy/receipts", async (c) => {
    const stats = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.intakeService.getReceiptStorageStats(),
    );
    return c.json({ stats });
  });

  app.post("/api/v1/privacy/receipts/purge", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const result = await tenantScope.withTenant(c.get("user").id, (tenant) =>
      tenant.intakeService.purgeReceiptImages(body),
    );
    return c.json(result);
  });

  if (options.webDistDir) {
    mountStaticWebDist(app, options.webDistDir);
  }

  const closeResources = () => {
    if (closed) return;
    closed = true;
    runManager.dispose();
    tenantScope.releaseAllWaiters();
    sqlite.close();
  };

  let sweepInFlight: Promise<{
    skippedReentry: boolean;
    purgedSessions: number;
    expiredPendingActions: number;
    purgedReceipts: number;
    purgedOrphanReceipts: number;
    prunedAuditEvents: number;
    prunedAdminAudits: number;
    prunedQuotaRows: number;
    remindersSent: number;
  }> | null = null;

  let shutdownPromise: Promise<void> | null = null;
  const beginShutdown = (graceMs = 10_000): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      draining = true;
      runManager.abortAll();
      for (const controller of activeSseControllers) {
        controller.abort();
      }
      const deadline = Date.now() + Math.max(0, graceMs);
      if (sweepInFlight) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          sweepInFlight.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, graceMs));
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      const remainingMs = Math.max(0, deadline - Date.now());
      await tenantScope.waitForIdle(remainingMs);
      closeResources();
    })();
    return shutdownPromise;
  };

  const envRetentionRaw = process.env.AGENTMEAL_RECEIPT_RETENTION_DAYS?.trim();
  const envRetentionDays =
    envRetentionRaw && Number.isFinite(Number(envRetentionRaw))
      ? Math.floor(Number(envRetentionRaw))
      : null;
  const receiptRetentionDays =
    options.receiptRetentionDays !== undefined
      ? options.receiptRetentionDays
      : envRetentionDays;

  const envAuditRetentionRaw =
    process.env.AGENTMEAL_AUDIT_RETENTION_DAYS?.trim();
  const envAuditRetentionDays =
    envAuditRetentionRaw !== undefined &&
    envAuditRetentionRaw !== "" &&
    Number.isFinite(Number(envAuditRetentionRaw))
      ? Math.max(0, Math.floor(Number(envAuditRetentionRaw)))
      : 180;
  const auditRetentionDays =
    options.auditRetentionDays !== undefined
      ? options.auditRetentionDays === null
        ? 0
        : Math.max(0, Math.floor(options.auditRetentionDays))
      : envAuditRetentionDays;

  const runMaintenanceSweep = async () => {
    if (draining || closed || sweepInFlight) {
      return {
        skippedReentry: true,
        purgedSessions: 0,
        expiredPendingActions: 0,
        purgedReceipts: 0,
        purgedOrphanReceipts: 0,
        prunedAuditEvents: 0,
        prunedAdminAudits: 0,
        prunedQuotaRows: 0,
        remindersSent: 0,
      };
    }

    const run = (async () => {
      const now = clock.now();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      const cutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
      const purgedSessions = controlRepo.deleteExpiredSessions(cutoffIso);
      const expiredPendingActions = controlRepo.expirePendingActions(nowIso);
      let purgedReceipts = 0;
      let purgedOrphanReceipts = 0;

      if (receiptRetentionDays && receiptRetentionDays > 0) {
        const olderThanIso = new Date(
          nowMs - receiptRetentionDays * 24 * 60 * 60 * 1000,
        ).toISOString();
        const candidateUserIds =
          controlRepo.listUsersWithOldReceipts(olderThanIso);
        for (const userId of candidateUserIds) {
          if (draining || closed) break;
          const res = await tenantScope.withTenant(userId, (tenant) =>
            tenant.intakeService.purgeReceiptImages(
              {
                olderThanDays: receiptRetentionDays,
                includeFailed: false,
              },
              { actor: "system", includeCancelled: true },
            ),
          );
          purgedReceipts += res.purgedCount;
        }
        if (purgedReceipts > 0) {
          logSink.write({
            level: "info",
            timestamp: clock.now().toISOString(),
            code: "RECEIPT_RETENTION_PURGED",
            message: `后台保留策略已自动清理超期小票原图`,
            details: { purgedReceipts, retentionDays: receiptRetentionDays },
          });
        }
      }

      // 24h-grace orphan receipt cleanup (DB rows without drafts + unreferenced disk files)
      const orphanUserIds = controlRepo.listUsersWithOrphanReceipts(cutoffIso);
      for (const userId of orphanUserIds) {
        if (draining || closed) break;
        const res = await tenantScope.withTenant(userId, (tenant) =>
          tenant.intakeService.purgeOrphanReceiptImages(24),
        );
        purgedOrphanReceipts += res.purgedCount;
      }

      if (!draining && !closed) {
        const imageStore = tenantScope.getImageStore();
        const activePaths = controlRepo.listActiveReceiptRelativePaths();
        const diskFiles = await imageStore.listStoredImages();
        const orphanDiskCutoffMs = nowMs - 24 * 60 * 60 * 1000;
        let purgedDiskOrphans = 0;
        for (const file of diskFiles) {
          if (draining || closed) break;
          if (activePaths.has(file.relativePath)) continue;
          if (file.mtimeMs > orphanDiskCutoffMs) continue;
          await imageStore.purgeImage(file.relativePath);
          purgedDiskOrphans += 1;
        }
        purgedOrphanReceipts += purgedDiskOrphans;
        await imageStore.removeEmptyMonthDirs();

        if (purgedOrphanReceipts > 0) {
          logSink.write({
            level: "info",
            timestamp: clock.now().toISOString(),
            code: "ORPHAN_RECEIPTS_PURGED",
            message: `后台巡检已清理超过 24 小时的孤儿小票原图`,
            details: { purgedOrphanReceipts, purgedDiskOrphans },
          });
        }
      }

      let remindersSent = 0;
      const dueReminderUserIds = controlRepo.listDueReminderUserIds(nowIso);
      if (dueReminderUserIds.length > 0 && !draining && !closed) {
        const REMINDER_SWEEP_CONCURRENCY = 4;
        let nextIndex = 0;
        const workerCount = Math.min(
          REMINDER_SWEEP_CONCURRENCY,
          dueReminderUserIds.length,
        );
        const workers = Array.from({ length: workerCount }, async () => {
          while (!draining && !closed) {
            const idx = nextIndex++;
            const userId = dueReminderUserIds[idx];
            if (!userId) break;
            try {
              const res = await tenantScope.withReminderService(
                userId,
                (reminderService) => reminderService.runScheduledCheck(),
              );
              if (res.action === "sent") {
                remindersSent += 1;
              }
            } catch (err) {
              logSink.write({
                level: "warn",
                timestamp: clock.now().toISOString(),
                code: "REMINDER_SWEEP_ERROR",
                message:
                  err instanceof Error
                    ? err.message
                    : "租户临期提醒巡检执行异常",
                details: { userId },
              });
            }
          }
        });
        await Promise.all(workers);
      }
      if (remindersSent > 0) {
        logSink.write({
          level: "info",
          timestamp: clock.now().toISOString(),
          code: "EXPIRING_REMINDERS_SENT",
          message: `定时巡检已发送临期食材 Webhook 提醒`,
          details: { remindersSent },
        });
      }

      let prunedAuditEvents = 0;
      let prunedAdminAudits = 0;
      let prunedQuotaRows = 0;
      if (!draining && !closed && auditRetentionDays > 0) {
        const auditCutoffIso = new Date(
          nowMs - auditRetentionDays * 24 * 60 * 60 * 1000,
        ).toISOString();
        const auditCutoffDate = auditCutoffIso.slice(0, 10);
        const pruned = controlRepo.pruneOldRetentionRecords({
          cutoffIso: auditCutoffIso,
          cutoffDate: auditCutoffDate,
        });
        prunedAuditEvents = pruned.deletedAudits;
        prunedAdminAudits = pruned.deletedAdminAudits;
        prunedQuotaRows = pruned.deletedQuotaRows;
      }

      const totalDeleted =
        purgedSessions +
        purgedReceipts +
        purgedOrphanReceipts +
        prunedAuditEvents +
        prunedAdminAudits +
        prunedQuotaRows;
      if (!draining && !closed && totalDeleted > 0) {
        try {
          sqlite.runIncrementalVacuum(64);
        } catch {
          // Non-fatal maintenance optimization
        }
      }

      return {
        skippedReentry: false,
        purgedSessions,
        expiredPendingActions,
        purgedReceipts,
        purgedOrphanReceipts,
        prunedAuditEvents,
        prunedAdminAudits,
        prunedQuotaRows,
        remindersSent,
      };
    })();

    sweepInFlight = run;
    try {
      return await run;
    } finally {
      if (sweepInFlight === run) {
        sweepInFlight = null;
      }
    }
  };

  return {
    app,
    sqlite,
    controlRepo,
    authService,
    adminService,
    tenantScope,
    hasSecretsMasterKey: secretCipher.hasCurrentMasterKey(),
    logSink,
    ready,
    runMaintenanceSweep,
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
