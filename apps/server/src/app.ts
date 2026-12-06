import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { ZodError } from "zod";
import {
  AuthLoginInputSchema,
  CreateIntakeDraftFromImageMetaSchema,
  PROTOCOL_VERSION,
  SendMessageInputSchema,
} from "@agent-meal/protocol";
import { LanAuthManager, type LanAuthOptions } from "./lan-auth.js";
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

export interface LogSink {
  write(entry: Record<string, unknown>): void;
}

class FileAndConsoleLogSink implements LogSink {
  private readonly logPath: string;

  constructor(dataDir: string) {
    this.logPath = path.resolve(dataDir, "logs", "server.log");
  }

  write(entry: Record<string, unknown>): void {
    const safe = redact(entry);
    const line = `${JSON.stringify(safe)}\n`;
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    fs.appendFileSync(this.logPath, line, "utf8");
  }
}

export interface CreateServerAppOptions {
  dataDir: string;
  webDistDir?: string;
  lanAuth?: LanAuthOptions;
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
  app: Hono;
  dbPath: string;
  sqlite: SqliteDatabase;
  auditRepo: AuditRepository;
  close: () => void;
}

export function createServerApp(
  options: CreateServerAppOptions,
): ServerAppContext {
  const lanAuth = new LanAuthManager(options.lanAuth);
  const dbPath = path.resolve(options.dataDir, "agentmeal.db");
  const sqlite = new SqliteDatabase(dbPath);
  const inventoryRepo = new SqliteInventoryRepository(sqlite);
  const draftRepo = new SqliteIntakeDraftRepository(sqlite);
  const profileRepo = new SqliteProfileRepository(sqlite);
  const mealLogRepo = new SqliteMealLogRepository(sqlite);
  const conversationRepo = new SqliteConversationRepository(sqlite);
  const pendingActionRepo = new SqlitePendingActionRepository(sqlite);
  const auditRepo = new SqliteAuditRepository(sqlite);
  const imageStore = new LocalImageStore(options.dataDir);
  const secretStore = new FileSecretStore(options.dataDir);

  const clock: Clock = options.clock ?? { now: () => new Date() };
  const ids: IdGenerator = options.ids ?? {
    nextId: (prefix = "id") =>
      `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
  };
  const logSink: LogSink =
    options.logSink ?? new FileAndConsoleLogSink(options.dataDir);
  const visionProvider =
    options.visionProvider ?? new PiVisionIntakeProvider(secretStore);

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
  const providerSettingsService = new ProviderSettingsService(
    secretStore,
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
    options.contextSummarizer ?? new DeterministicFallbackSummarizer(),
    clock,
    ids,
    options.compactionConfig,
  );
  const agentRuntime: AgentRuntime =
    options.agentRuntime ??
    new PiAgentRuntime({
      secretStore,
      streamFn: options.piStreamFn,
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

  const app = new Hono();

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

  app.get("/api/v1/health", (c) =>
    c.json({ status: "ok", version: PROTOCOL_VERSION }),
  );

  app.get("/api/v1/auth/status", (c) => {
    const authenticated = lanAuth.isRequestAuthenticated(
      c.req.raw.headers,
      clock.now().getTime(),
    );
    return c.json({
      lanMode: lanAuth.enabled,
      authRequired: lanAuth.enabled,
      authenticated,
    });
  });

  app.post("/api/v1/auth/login", async (c) => {
    if (!lanAuth.enabled) {
      return c.json({
        lanMode: false,
        authRequired: false,
        authenticated: true,
      });
    }

    const body = await c.req.json();
    const { passphrase } = AuthLoginInputSchema.parse(body);
    const now = clock.now();
    const valid = lanAuth.verifyPassphrase(passphrase);

    if (!valid) {
      auditRepo.append({
        id: ids.nextId("aud"),
        eventType: "auth.login_failed",
        actor: "user",
        entityType: "Session",
        entityId: null,
        payload: { mode: "lan" },
        createdAt: now.toISOString(),
      });
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "访问口令不正确，请重试。",
        statusCode: 401,
      });
    }

    auditRepo.append({
      id: ids.nextId("aud"),
      eventType: "auth.login_succeeded",
      actor: "user",
      entityType: "Session",
      entityId: null,
      payload: { mode: "lan" },
      createdAt: now.toISOString(),
    });

    c.header("Set-Cookie", lanAuth.issueSessionCookie(now.getTime()));
    return c.json({
      lanMode: true,
      authRequired: true,
      authenticated: true,
    });
  });

  app.post("/api/v1/auth/logout", (c) => {
    c.header("Set-Cookie", lanAuth.clearSessionCookie());
    return c.json({
      lanMode: lanAuth.enabled,
      authRequired: lanAuth.enabled,
      authenticated: !lanAuth.enabled,
    });
  });

  app.use("/api/v1/*", async (c, next) => {
    const reqPath = c.req.path;
    if (
      !lanAuth.enabled ||
      reqPath === "/api/v1/health" ||
      reqPath.startsWith("/api/v1/auth/")
    ) {
      await next();
      return;
    }

    if (
      !lanAuth.isRequestAuthenticated(
        c.req.raw.headers,
        clock.now().getTime(),
      )
    ) {
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "局域网模式需要先输入访问口令解锁。",
        statusCode: 401,
      });
    }

    await next();
  });

  app.post("/api/v1/intake-drafts/from-image", async (c) => {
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
    const draft = await intakeService.createDraftFromImage({
      bytes,
      declaredMimeType: file.type || undefined,
      sourceType: meta.sourceType,
    });

    return c.json({ draft }, 201);
  });

  app.get("/api/v1/intake-drafts/:id", (c) => {
    const draft = intakeService.getDraft(c.req.param("id"));
    return c.json({ draft });
  });

  app.post("/api/v1/intake-drafts/:id/confirm", async (c) => {
    const body = await c.req.json();
    const result = intakeService.confirmDraft(c.req.param("id"), body);
    return c.json(result);
  });

  app.get("/api/v1/inventory", (c) => {
    const query = c.req.query();
    const items = inventoryService.list({
      query: query.query || undefined,
      category: query.category || undefined,
      location: (query.location as "fridge" | "freezer" | "pantry") || undefined,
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
    const item = inventoryService.create(body);
    return c.json({ item }, 201);
  });

  app.patch("/api/v1/inventory/:id", async (c) => {
    const body = await c.req.json();
    const item = inventoryService.update(c.req.param("id"), body);
    return c.json({ item });
  });

  app.delete("/api/v1/inventory/:id", (c) => {
    inventoryService.delete(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.get("/api/v1/profile", (c) => {
    const profile = profileService.get();
    return c.json({ profile });
  });

  app.put("/api/v1/profile", async (c) => {
    const body = await c.req.json();
    const profile = profileService.update(body);
    return c.json({ profile });
  });

  app.get("/api/v1/meal-logs", (c) => {
    const query = c.req.query();
    const logs = mealLogService.listRecent({
      days: query.days !== undefined ? Number(query.days) : undefined,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
    });
    return c.json({ logs });
  });

  app.post("/api/v1/meal-logs", async (c) => {
    const body = await c.req.json();
    const log = mealLogService.create(body, "user");
    return c.json({ log }, 201);
  });

  app.delete("/api/v1/meal-logs/:id", (c) => {
    mealLogService.delete(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.get("/api/v1/conversations", (c) => {
    const conversations = conversationService.listConversations();
    return c.json({ conversations });
  });

  app.post("/api/v1/conversations", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const created = conversationService.createConversation(body);
    return c.json(created, 201);
  });

  app.get("/api/v1/conversations/:id", (c) => {
    const detail = conversationService.getConversationDetail(c.req.param("id"));
    return c.json(detail);
  });

  app.patch("/api/v1/conversations/:id/working-context", async (c) => {
    const body = await c.req.json();
    const workingContext = conversationService.patchWorkingContext(
      c.req.param("id"),
      body,
    );
    return c.json({ workingContext });
  });

  app.post("/api/v1/conversations/:id/messages", async (c) => {
    const conversationId = c.req.param("id");
    const rawBody = await c.req.json();
    const { content } = SendMessageInputSchema.parse(rawBody);
    conversationService.getConversationDetail(conversationId);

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
        await agentService.sendMessage(conversationId, content, {
          onEvent: (ev) => enqueue(ev.type, ev),
          signal: c.req.raw.signal,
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
      }
    });
  });

  app.post("/api/v1/pending-actions/:id/decision", async (c) => {
    const body = await c.req.json();
    const output = pendingActionService.decide(c.req.param("id"), body);
    return c.json(output);
  });

  app.get("/api/v1/settings/provider", (c) => {
    const settings = providerSettingsService.getView();
    return c.json({ settings });
  });

  app.put("/api/v1/settings/provider", async (c) => {
    const body = await c.req.json();
    const settings = providerSettingsService.update(body);
    return c.json({ settings });
  });

  app.get("/api/v1/privacy/receipts", (c) => {
    const stats = intakeService.getReceiptStorageStats();
    return c.json({ stats });
  });

  app.post("/api/v1/privacy/receipts/purge", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const result = await intakeService.purgeReceiptImages(body);
    return c.json(result);
  });

  if (options.webDistDir) {
    mountStaticWebDist(app, options.webDistDir);
  }

  return {
    app,
    dbPath,
    sqlite,
    auditRepo,
    close: () => sqlite.close(),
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

function mountStaticWebDist(app: Hono, webDistDir: string): void {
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
