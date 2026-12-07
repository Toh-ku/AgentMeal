import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { ZodError } from "zod";
import {
  CreateIntakeDraftFromImageMetaSchema,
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
  type AgentRuntime,
  type AuditRepository,
  type Clock,
  type CompactionConfig,
  type ContextSummarizer,
  type IdGenerator,
  type VisionIntakeProvider,
} from "@agent-meal/core";
import {
  ControlDatabase,
  FileSecretStore,
  ScryptPasswordHasher,
  SqliteControlRepository,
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
  FilesystemTenantStorageInspector,
  TenantRuntimePool,
} from "./tenant-pool.js";

export type { LogSink } from "./rotating-log-sink.js";

export const SESSION_COOKIE_NAME = "agentmeal_session";

export interface CreateServerAppOptions {
  dataDir: string;
  webDistDir?: string;
  trustProxy?: boolean;
  quotaTimeZone?: string;
  maxActiveTenants?: number;
  tenantIdleTimeoutMs?: number;
  authRateLimit?: Partial<RateLimitConfig>;
  bootstrapAdmin?: { username: string; password: string };
  visionProvider?: VisionIntakeProvider;
  agentRuntime?: AgentRuntime;
  piStreamFn?: PiAgentRuntimeOptions["streamFn"];
  contextSummarizer?: ContextSummarizer;
  compactionConfig?: Partial<CompactionConfig>;
  clock?: Clock;
  ids?: IdGenerator;
  logSink?: LogSink;
}

export interface ServerAppContext {
  app: Hono<{ Variables: { user: UserAccount } }>;
  controlDbPath: string;
  controlDb: ControlDatabase;
  controlRepo: SqliteControlRepository;
  authService: AuthService;
  quotaService: QuotaService;
  adminService: AdminService;
  tenantPool: TenantRuntimePool;
  logSink: LogSink;
  runMaintenanceSweep: () => { evictedTenants: number; purgedSessions: number };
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

  const controlDbPath = path.resolve(options.dataDir, "control.db");
  const controlDb = new ControlDatabase(controlDbPath);
  const controlRepo = new SqliteControlRepository(controlDb);
  const passwordHasher = new ScryptPasswordHasher();

  const sharedSecretStore = new FileSecretStore(options.dataDir, {
    allowEnvFallback: true,
  });

  const adminAuditAdapter: AuditRepository = {
    append: (event) => controlRepo.appendAdminAudit(event),
    listRecent: (limit) => controlRepo.listRecentAdminAudits(limit),
  };

  const sharedProviderSettingsService = new ProviderSettingsService(
    sharedSecretStore,
    adminAuditAdapter,
    clock,
    ids,
  );

  const tenantPool = new TenantRuntimePool({
    dataDir: options.dataDir,
    sharedSecretStore,
    maxActiveTenants: options.maxActiveTenants,
    idleTimeoutMs: options.tenantIdleTimeoutMs,
    visionProvider: options.visionProvider,
    agentRuntime: options.agentRuntime,
    piStreamFn: options.piStreamFn,
    contextSummarizer: options.contextSummarizer,
    compactionConfig: options.compactionConfig,
    clock,
    ids,
  });

  const authService = new AuthService(
    controlRepo,
    controlDb,
    passwordHasher,
    clock,
    ids,
  );
  const quotaService = new QuotaService(controlRepo, controlDb, clock, {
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
  const storageInspector = new FilesystemTenantStorageInspector(options.dataDir);
  const adminService = new AdminService(
    controlRepo,
    controlDb,
    sharedProviderSettingsService,
    storageInspector,
    clock,
    ids,
    (disabledUserId) => tenantPool.evict(disabledUserId),
    quotaService.timeZone,
  );

  if (options.bootstrapAdmin) {
    authService.ensureEnvAdmin(
      options.bootstrapAdmin.username,
      options.bootstrapAdmin.password,
    );
  }

  const authRateLimiter = new SlidingWindowRateLimiter(options.authRateLimit);
  let draining = false;
  let closed = false;
  const activeSseControllers = new Set<AbortController>();

  const app = new Hono<{ Variables: { user: UserAccount } }>();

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
    const { user, sessionToken } = authService.bootstrapAdmin(body);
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
    const { user, sessionToken } = authService.registerWithInvite(body);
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
    const { user, sessionToken } = authService.login(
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
    const file = formData.get("file");
    if (!(file instanceof File)) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "缺少图片字段 file。",
        statusCode: 400,
      });
    }

    const meta = CreateIntakeDraftFromImageMetaSchema.parse({
      sourceType: formData.get("sourceType") ?? undefined,
    });

    const bytes = new Uint8Array(await file.arrayBuffer());
    const draft = await tenantPool.withTenant(user.id, async (tenant) => {
      if (!tenant.hasPersonalApiKey()) {
        quotaService.consumeSharedQuota(user, "vision");
      }

      return tenant.intakeService.createDraftFromImage({
        bytes,
        declaredMimeType: file.type || undefined,
        sourceType: meta.sourceType,
      });
    });

    return c.json({ draft }, 201);
  });

  app.get("/api/v1/intake-drafts/:id", async (c) => {
    const draft = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.intakeService.getDraft(c.req.param("id")),
    );
    return c.json({ draft });
  });

  app.post("/api/v1/intake-drafts/:id/confirm", async (c) => {
    const body = await c.req.json();
    const result = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.intakeService.confirmDraft(c.req.param("id"), body),
    );
    return c.json(result);
  });

  app.get("/api/v1/inventory", async (c) => {
    const query = c.req.query();
    const items = await tenantPool.withTenant(c.get("user").id, (tenant) =>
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
    const item = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.inventoryService.create(body),
    );
    return c.json({ item }, 201);
  });

  app.patch("/api/v1/inventory/:id", async (c) => {
    const body = await c.req.json();
    const item = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.inventoryService.update(c.req.param("id"), body),
    );
    return c.json({ item });
  });

  app.delete("/api/v1/inventory/:id", async (c) => {
    await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.inventoryService.delete(c.req.param("id")),
    );
    return c.json({ deleted: true });
  });

  app.get("/api/v1/profile", async (c) => {
    const profile = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.profileService.get(),
    );
    return c.json({ profile });
  });

  app.put("/api/v1/profile", async (c) => {
    const body = await c.req.json();
    const profile = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.profileService.update(body),
    );
    return c.json({ profile });
  });

  app.get("/api/v1/meal-logs", async (c) => {
    const query = c.req.query();
    const logs = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.mealLogService.listRecent({
        days: query.days !== undefined ? Number(query.days) : undefined,
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
      }),
    );
    return c.json({ logs });
  });

  app.post("/api/v1/meal-logs", async (c) => {
    const body = await c.req.json();
    const log = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.mealLogService.create(body, "user"),
    );
    return c.json({ log }, 201);
  });

  app.delete("/api/v1/meal-logs/:id", async (c) => {
    await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.mealLogService.delete(c.req.param("id")),
    );
    return c.json({ deleted: true });
  });

  app.get("/api/v1/conversations", async (c) => {
    const query = c.req.query();
    const conversations = await tenantPool.withTenant(
      c.get("user").id,
      (tenant) =>
        tenant.conversationService.listConversations({
          includeArchived: query.includeArchived === "true" ? true : undefined,
          archivedOnly: query.archivedOnly === "true" ? true : undefined,
          limit: query.limit !== undefined ? Number(query.limit) : undefined,
        }),
    );
    return c.json({ conversations });
  });

  app.post("/api/v1/conversations", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const created = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.conversationService.createConversation(body),
    );
    return c.json(created, 201);
  });

  app.get("/api/v1/conversations/:id", async (c) => {
    const detail = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.conversationService.getConversationDetail(c.req.param("id")),
    );
    return c.json(detail);
  });

  app.patch("/api/v1/conversations/:id", async (c) => {
    const body = await c.req.json();
    const conversation = await tenantPool.withTenant(
      c.get("user").id,
      (tenant) =>
        tenant.conversationService.updateConversation(c.req.param("id"), body),
    );
    return c.json({ conversation });
  });

  app.delete("/api/v1/conversations/:id", async (c) => {
    await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.conversationService.deleteConversation(c.req.param("id")),
    );
    return c.json({ deleted: true });
  });

  app.patch("/api/v1/conversations/:id/working-context", async (c) => {
    const body = await c.req.json();
    const workingContext = await tenantPool.withTenant(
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

    const lease = tenantPool.acquire(user.id);
    const { tenant } = lease;
    try {
      tenant.conversationService.getConversationDetail(conversationId);
      if (tenant.agentService.isConversationBusy(conversationId)) {
        throw new AppError({
          code: "CONVERSATION_BUSY",
          message: "当前会话正在生成回复，请等待本轮完成后再发送。",
          statusCode: 409,
          retryable: true,
        });
      }

      if (!tenant.hasPersonalApiKey()) {
        quotaService.consumeSharedQuota(user, "chat");
      }
    } catch (err) {
      lease.release();
      throw err;
    }

    const sseController = new AbortController();
    activeSseControllers.add(sseController);
    const onClientAbort = () => sseController.abort();
    if (c.req.raw.signal.aborted) {
      sseController.abort();
    } else {
      c.req.raw.signal.addEventListener("abort", onClientAbort, { once: true });
    }

    return streamSSE(c, async (stream) => {
      const eventQueue: Promise<void>[] = [];
      const enqueue = (eventType: string, data: unknown) => {
        eventQueue.push(
          stream.writeSSE({
            event: eventType,
            data: JSON.stringify(data),
          }),
        );
      };

      try {
        await tenant.agentService.sendMessage(conversationId, content, {
          onEvent: (ev) => enqueue(ev.type, ev),
          signal: sseController.signal,
        });
        await Promise.all(eventQueue);
      } catch (err) {
        const appErr =
          err instanceof AppError
            ? err
            : new AppError({
                code: "INTERNAL_ERROR",
                message:
                  err instanceof Error ? err.message : "对话处理失败，请重试。",
                statusCode: 500,
                retryable: true,
              });
        logSink.write({
          level: "error",
          timestamp: clock.now().toISOString(),
          path: c.req.path,
          code: appErr.code,
          message: appErr.message,
        });
        await stream.writeSSE({
          event: "error",
          data: JSON.stringify({
            type: "error",
            code: appErr.code,
            message: appErr.message,
            retryable: appErr.retryable,
          }),
        });
      } finally {
        c.req.raw.signal.removeEventListener("abort", onClientAbort);
        activeSseControllers.delete(sseController);
        lease.release();
      }
    });
  });

  app.post("/api/v1/pending-actions/:id/decision", async (c) => {
    const body = await c.req.json();
    const output = await tenantPool.withTenant(c.get("user").id, (tenant) =>
      tenant.pendingActionService.decide(c.req.param("id"), body),
    );
    return c.json(output);
  });

  app.get("/api/v1/settings/provider", async (c) => {
    const user = c.get("user");
    const settings = await tenantPool.withTenant(user.id, (tenant) => {
      const personalView = tenant.personalProviderSettingsService.getView();
      const hasSharedKey =
        sharedProviderSettingsService.getView().apiKeyConfigured;
      const quota = quotaService.getQuotaStatus({
        user,
        hasPersonalKey: tenant.hasPersonalApiKey(),
        hasSharedKey,
      });
      return { ...personalView, quota };
    });
    return c.json({ settings });
  });

  app.put("/api/v1/settings/provider", async (c) => {
    const user = c.get("user");
    const body = await c.req.json();
    const settings = await tenantPool.withTenant(user.id, (tenant) => {
      const personalView = tenant.personalProviderSettingsService.update(body);
      const hasSharedKey =
        sharedProviderSettingsService.getView().apiKeyConfigured;
      const quota = quotaService.getQuotaStatus({
        user,
        hasPersonalKey: tenant.hasPersonalApiKey(),
        hasSharedKey,
      });
      return { ...personalView, quota };
    });
    return c.json({ settings });
  });

  app.get("/api/v1/privacy/receipts", async (c) => {
    const stats = await tenantPool.withTenant(c.get("user").id, (tenant) =>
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
    const result = await tenantPool.withTenant(c.get("user").id, (tenant) =>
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
    tenantPool.closeAll();
    controlDb.close();
  };

  let shutdownPromise: Promise<void> | null = null;
  const beginShutdown = (graceMs = 10_000): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      draining = true;
      for (const controller of activeSseControllers) {
        controller.abort();
      }
      await tenantPool.waitForIdle(graceMs);
      closeResources();
    })();
    return shutdownPromise;
  };

  const runMaintenanceSweep = () => {
    const nowMs = clock.now().getTime();
    const evictedTenants = tenantPool.evictIdle(nowMs);
    const cutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const purgedSessions = controlRepo.deleteExpiredSessions(cutoffIso);
    return { evictedTenants, purgedSessions };
  };

  return {
    app,
    controlDbPath,
    controlDb,
    controlRepo,
    authService,
    quotaService,
    adminService,
    tenantPool,
    logSink,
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
