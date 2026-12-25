import crypto from "node:crypto";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { ZodError, z } from "zod";
import {
  ContextCompactionResultSchema,
  ReceiptSourceTypeSchema,
  type LlmUsageOperation,
} from "@agent-meal/protocol";
import {
  AppError,
  StdoutJsonLogSink,
  estimateTokens,
  redact,
  redactString,
  runWithTraceContext,
  type Clock,
  type IdGenerator,
  type LlmUsageLedgerRepository,
  type LogSink,
  type RateLimiter,
} from "@agent-meal/core";
import type { createRedisClient } from "@agent-meal/adapters";
import { PricingCalculator } from "./pricing.js";
import {
  ProviderPool,
  estimateChatRequestInputTokens,
  type GatewayChatMessage,
  type GatewayToolSpec,
} from "./provider-pool.js";
import {
  GatewayRateLimiter,
  type GatewayRateLimitConfig,
  type TokenRateLease,
} from "./rate-limit.js";

type RedisClient = ReturnType<typeof createRedisClient>;

const DEFAULT_RECEIPT_SYSTEM_PROMPT = [
  "你是一名食材小票与生鲜订单截图结构化提取助手。",
  "请仅输出严格合法的 JSON 对象（不要输出任何解释或多余文本，字符串值内不要出现英文双引号，用中文引号或省略），格式如下：",
  '{"purchasedAt":"YYYY-MM-DD 或 null","items":[{"rawText":"原文行","name":"标准食材名","category":"vegetable|meat|seafood|egg_dairy|fruit|grain|condiment|snack|non_food|other","quantity":1,"unit":"个|g|kg|盒|袋|瓶|L|份","location":"fridge|freezer|pantry","estimatedShelfLifeDays":7,"confidence":0.9,"isFood":true}]}',
].join("\n");

const DEFAULT_SUMMARIZER_SYSTEM_PROMPT = [
  "你是一名饮食决策对话的滚动上下文摘要压缩助手。",
  "请仅输出严格合法的 JSON 对象，格式如下：",
  '{"confirmedDecisions":["已确定的做饭/点菜决定"],"rejectedOptions":["用户明确排除或拒绝的菜品/方向"],"mentionedFacts":["用户提到的重要事实、临时偏好或食材情况"],"openQuestions":["尚未解决的待追问问题"]}',
].join("\n");

const GatewayToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  parameters: z.record(z.unknown()).default({}),
});

const GatewayMessageContentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }),
  z.object({ type: z.literal("thinking"), thinking: z.string() }),
  z.object({
    type: z.literal("toolCall"),
    id: z.string(),
    name: z.string(),
    arguments: z.record(z.unknown()).default({}),
  }),
]);

const GatewayMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "toolResult"]),
  content: z.union([z.string(), z.array(GatewayMessageContentBlockSchema)]),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  toolsAdded: z.array(GatewayToolSchema).optional(),
});

const ChatStreamRequestSchema = z.object({
  systemPrompt: z.string().optional(),
  messages: z.array(GatewayMessageSchema).min(1),
  tools: z.array(GatewayToolSchema).optional(),
  model: z.string().min(1).optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoning: z
    .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
    .optional(),
  samplingParams: z.record(z.unknown()).optional(),
});

const VisionExtractRequestSchema = z.object({
  images: z
    .array(
      z.object({
        data: z.string().min(1),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
      }),
    )
    .min(1)
    .max(4),
  sourceType: ReceiptSourceTypeSchema.default("receipt_photo"),
  systemPrompt: z.string().optional(),
  userPrompt: z.string().optional(),
  model: z.string().min(1).optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  samplingParams: z.record(z.unknown()).optional(),
});

const SummarizeRequestSchema = z.object({
  systemPrompt: z.string().optional(),
  userPrompt: z.string().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["system", "user", "assistant"]),
        content: z.string(),
      }),
    )
    .optional(),
  model: z.string().min(1).optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
});

const EmbeddingsRequestSchema = z.object({
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  model: z.string().min(1).optional(),
  dimensions: z.number().int().positive().optional(),
});

export function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;

  const tryParse = (
    text: string,
  ): { ok: true; value: unknown } | { ok: false; err: unknown } => {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (err) {
      return { ok: false, err };
    }
  };

  const direct = tryParse(candidate);
  if (direct.ok) return direct.value;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = candidate.slice(start, end + 1);
    const slicedRes = tryParse(sliced);
    if (slicedRes.ok) return slicedRes.value;

    const repaired = sliced
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/}\s*\r?\n?\s*{/g, "},{");
    const repairedRes = tryParse(repaired);
    if (repairedRes.ok) return repairedRes.value;

    throw new AppError({
      code: "VLM_EXTRACTION_FAILED",
      message: `模型 JSON 解析失败: ${
        repairedRes.err instanceof Error
          ? repairedRes.err.message
          : String(repairedRes.err)
      }`,
      statusCode: 502,
      retryable: true,
    });
  }

  throw new AppError({
    code: "VLM_EXTRACTION_FAILED",
    message: `模型未返回可解析 JSON: ${trimmed.slice(0, 120)}`,
    statusCode: 502,
    retryable: true,
  });
}

function timingSafeTokenMatch(provided: string, expected: string): boolean {
  if (!expected) return false;
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function createIdGenerator(): IdGenerator {
  return {
    nextId(prefix = "id") {
      return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
    },
  };
}

function getRequestMetadata(c: Context, ids: IdGenerator): {
  traceId: string;
  requestId: string;
  correlationId: string | null;
  userId: string;
} {
  const traceId = c.req.header("x-trace-id")?.trim() || ids.nextId("trc");
  const requestId = c.req.header("x-request-id")?.trim() || ids.nextId("req");
  const correlationId = c.req.header("x-correlation-id")?.trim() || null;
  const userId = c.req.header("x-user-id")?.trim() || "system";
  return { traceId, requestId, correlationId, userId };
}

function formatErrorResponse(err: unknown): {
  statusCode: number;
  code:
    | "VALIDATION_ERROR"
    | "UNAUTHORIZED"
    | "FORBIDDEN"
    | "RATE_LIMITED"
    | "MODEL_TIMEOUT"
    | "VLM_EXTRACTION_FAILED"
    | "SERVICE_UNAVAILABLE"
    | "INTERNAL_ERROR";
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
} {
  if (err instanceof AppError) {
    return {
      statusCode: err.statusCode,
      code: err.code as
        | "VALIDATION_ERROR"
        | "UNAUTHORIZED"
        | "FORBIDDEN"
        | "RATE_LIMITED"
        | "MODEL_TIMEOUT"
        | "VLM_EXTRACTION_FAILED"
        | "SERVICE_UNAVAILABLE"
        | "INTERNAL_ERROR",
      message: err.message,
      retryable: err.retryable,
      details: err.details,
    };
  }
  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      code: "VALIDATION_ERROR",
      message: "请求参数校验失败。",
      retryable: false,
      details: { issues: err.issues.slice(0, 5) },
    };
  }
  return {
    statusCode: 500,
    code: "INTERNAL_ERROR",
    message: err instanceof Error ? redactString(err.message) : "模型网关内部错误。",
    retryable: false,
  };
}

export interface CreateLlmGatewayAppOptions {
  internalToken?: string;
  providerPool?: ProviderPool;
  pricing?: PricingCalculator;
  usageLedger?: LlmUsageLedgerRepository;
  requestRateLimiter?: RateLimiter;
  redis?: RedisClient;
  rateLimitConfig?: GatewayRateLimitConfig;
  checkPostgres?: () => Promise<boolean>;
  checkRedis?: () => Promise<boolean>;
  logSink?: LogSink;
  clock?: Clock;
  ids?: IdGenerator;
}

export interface LlmGatewayAppContext {
  app: Hono;
  providerPool: ProviderPool;
  pricing: PricingCalculator;
  rateLimiter: GatewayRateLimiter;
  logSink: LogSink;
  beginShutdown: (timeoutMs?: number) => Promise<void>;
}

export function createLlmGatewayApp(
  options: CreateLlmGatewayAppOptions = {},
): LlmGatewayAppContext {
  const internalToken =
    options.internalToken ?? process.env.LLM_GATEWAY_INTERNAL_TOKEN ?? "";
  const logSink =
    options.logSink ?? new StdoutJsonLogSink({ defaultService: "llm-gateway" });
  const pricing = options.pricing ?? new PricingCalculator();
  const providerPool =
    options.providerPool ?? new ProviderPool({ logSink });
  const rateLimiter = new GatewayRateLimiter({
    requestRateLimiter: options.requestRateLimiter,
    redis: options.redis,
    config: options.rateLimitConfig,
  });
  const clock = options.clock ?? { now: () => new Date() };
  const ids = options.ids ?? createIdGenerator();

  let shuttingDown = false;
  let inFlightCount = 0;
  const drainWaiters: Array<() => void> = [];

  const notifyDrain = () => {
    if (inFlightCount === 0 && drainWaiters.length > 0) {
      while (drainWaiters.length > 0) {
        drainWaiters.shift()?.();
      }
    }
  };

  const beginShutdown = async (timeoutMs: number = 10_000): Promise<void> => {
    shuttingDown = true;
    if (inFlightCount === 0) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(50, timeoutMs));
      timer.unref?.();
      drainWaiters.push(finish);
    });
  };

  const app = new Hono();

  app.onError(async (err, c) => {
    const formatted = formatErrorResponse(err);
    await logSink.write({
      level: formatted.statusCode >= 500 ? "error" : "warn",
      code: formatted.code,
      statusCode: formatted.statusCode,
      message: formatted.message,
      error: redact(err),
    });
    if (formatted.code === "RATE_LIMITED" && formatted.details?.retryAfterSeconds) {
      c.header("Retry-After", String(formatted.details.retryAfterSeconds));
    }
    return c.json(
      {
        error: {
          code: formatted.code,
          message: formatted.message,
          retryable: formatted.retryable,
          ...(formatted.details ? { details: formatted.details } : {}),
        },
      },
      formatted.statusCode as 400 | 401 | 403 | 429 | 500 | 502 | 503 | 504,
    );
  });

  // Track in-flight requests and bind TraceContext
  app.use("*", async (c, next) => {
    const meta = getRequestMetadata(c, ids);
    c.header("X-Trace-Id", meta.traceId);
    c.header("X-Request-Id", meta.requestId);
    inFlightCount += 1;
    try {
      await runWithTraceContext(
        {
          traceId: meta.traceId,
          requestId: meta.requestId,
          userId: meta.userId,
          service: "llm-gateway",
        },
        () => next(),
      );
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1);
      notifyDrain();
    }
  });

  // Enforce X-Internal-Token on /internal/v1/*
  app.use("/internal/v1/*", async (c, next) => {
    const provided = c.req.header("x-internal-token");
    if (provided === undefined || provided.trim() === "") {
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "缺少内部服务认证令牌 X-Internal-Token。",
        statusCode: 401,
        retryable: false,
      });
    }
    if (!timingSafeTokenMatch(provided, internalToken)) {
      throw new AppError({
        code: "FORBIDDEN",
        message: "内部服务认证令牌 X-Internal-Token 无效。",
        statusCode: 403,
        retryable: false,
      });
    }
    await next();
  });

  app.get("/healthz", (c) => {
    return c.json({
      ok: true,
      status: "healthy",
      service: "llm-gateway",
    });
  });

  app.get("/readyz", async (c) => {
    if (shuttingDown) {
      return c.json(
        {
          ok: false,
          status: "draining",
          checks: { postgres: "draining", redis: "draining" },
        },
        503,
      );
    }

    const [pgOk, redisOk] = await Promise.all([
      options.checkPostgres
        ? options.checkPostgres().catch(() => false)
        : Promise.resolve(true),
      options.checkRedis
        ? options.checkRedis().catch(() => false)
        : Promise.resolve(true),
    ]);

    const ok = pgOk && redisOk;
    return c.json(
      {
        ok,
        status: ok ? "ready" : "not_ready",
        checks: {
          postgres: pgOk ? "ok" : "error",
          redis: redisOk ? "ok" : "error",
        },
      },
      ok ? 200 : 503,
    );
  });

  const recordUsage = async (params: {
    requestId: string;
    correlationId: string | null;
    traceId: string;
    userId: string;
    operation: LlmUsageOperation;
    provider: string;
    model: string;
    fallbackUsed: boolean;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    ttftMs: number | null;
    durationMs: number;
    status: "ok" | "error";
    errorCode: string | null;
  }) => {
    const costUsd = pricing.calculateCostUsd({
      model: params.model,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens,
    });
    const creditsCharged = pricing.calculateCredits({
      operation: params.operation,
      costUsd,
      status: params.status,
    });

    const entry = {
      id: ids.nextId("usg"),
      requestId: params.requestId,
      correlationId: params.correlationId,
      traceId: params.traceId,
      userId: params.userId,
      operation: params.operation,
      provider: params.provider,
      model: params.model,
      fallbackUsed: params.fallbackUsed,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens,
      ttftMs: params.ttftMs,
      durationMs: params.durationMs,
      costUsd,
      creditsCharged,
      status: params.status,
      errorCode: params.errorCode,
      createdAt: clock.now().toISOString(),
    };

    if (options.usageLedger) {
      await options.usageLedger.record(entry);
    }

    await logSink.write({
      level: params.status === "ok" ? "info" : "warn",
      code: "LLM_USAGE_RECORDED",
      operation: params.operation,
      provider: params.provider,
      model: params.model,
      fallbackUsed: params.fallbackUsed,
      correlationId: params.correlationId,
      usage: {
        prompt: params.inputTokens,
        completion: params.outputTokens,
        cacheRead: params.cacheReadTokens,
      },
      ttftMs: params.ttftMs,
      durationMs: params.durationMs,
      costUsd,
      creditsCharged,
      status: params.status,
      errorCode: params.errorCode,
    });

    return {
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens,
      totalTokens: params.inputTokens + params.outputTokens,
      ttftMs: params.ttftMs,
      durationMs: params.durationMs,
      costUsd,
      creditsCharged,
    };
  };

  app.post("/internal/v1/chat/stream", async (c) => {
    const meta = getRequestMetadata(c, ids);
    const body = ChatStreamRequestSchema.parse(await c.req.json());
    const messages = body.messages as GatewayChatMessage[];
    const tools = body.tools as GatewayToolSpec[] | undefined;

    const estInputTokens = estimateChatRequestInputTokens(
      body.systemPrompt,
      messages,
      tools,
    );
    const lease = await rateLimiter.checkAndReserve({
      userId: meta.userId,
      estimatedTokens: estInputTokens,
    });

    return streamSSE(c, async (stream) => {
      const abortController = new AbortController();
      const onReqAbort = () => abortController.abort();
      c.req.raw.signal.addEventListener("abort", onReqAbort, { once: true });
      stream.onAbort(() => abortController.abort());

      const startedAt = performance.now();
      try {
        const res = await providerPool.streamChat(
          {
            operation: "chat",
            systemPrompt: body.systemPrompt,
            messages,
            tools,
            model: body.model,
            temperature: body.temperature,
            maxTokens: body.maxTokens,
            reasoning: body.reasoning,
            samplingParams: body.samplingParams,
            signal: abortController.signal,
          },
          {
            onDelta: async (delta) => {
              await stream.writeSSE({
                event: "delta",
                data: JSON.stringify({ delta }),
              });
            },
            onToolCall: async (toolCall) => {
              await stream.writeSSE({
                event: "tool_call",
                data: JSON.stringify(toolCall),
              });
            },
          },
        );

        await lease?.settle(res.usage.totalTokens).catch(() => {});

        const usageView = await recordUsage({
          requestId: meta.requestId,
          correlationId: meta.correlationId,
          traceId: meta.traceId,
          userId: meta.userId,
          operation: "chat",
          provider: res.provider,
          model: res.model,
          fallbackUsed: res.fallbackUsed,
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          cacheReadTokens: res.usage.cacheReadTokens,
          ttftMs: res.ttftMs,
          durationMs: res.durationMs,
          status: "ok",
          errorCode: null,
        });

        await stream.writeSSE({
          event: "done",
          data: JSON.stringify({
            provider: res.provider,
            model: res.model,
            fallbackUsed: res.fallbackUsed,
            stopReason: res.value.stopReason,
            usage: usageView,
          }),
        });
      } catch (err) {
        await lease?.release().catch(() => {});
        const formatted = formatErrorResponse(err);
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const fallbackModel =
          body.model ??
          providerPool.getProviders()[0]?.chatModel ??
          "unknown";
        const fallbackProvider =
          providerPool.getProviders()[0]?.id ?? "unknown";

        await recordUsage({
          requestId: meta.requestId,
          correlationId: meta.correlationId,
          traceId: meta.traceId,
          userId: meta.userId,
          operation: "chat",
          provider: fallbackProvider,
          model: fallbackModel,
          fallbackUsed: false,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          ttftMs: null,
          durationMs,
          status: "error",
          errorCode: formatted.code,
        }).catch(() => {});

        await stream.writeSSE({
          event: "error",
          data: JSON.stringify({
            code: formatted.code,
            message: formatted.message,
            retryable: formatted.retryable,
            statusCode: formatted.statusCode,
          }),
        });
      } finally {
        c.req.raw.signal.removeEventListener("abort", onReqAbort);
      }
    });
  });

  app.post("/internal/v1/vision/extract", async (c) => {
    const meta = getRequestMetadata(c, ids);
    const body = VisionExtractRequestSchema.parse(await c.req.json());

    const defaultUserPrompt =
      body.images.length > 1
        ? body.sourceType === "app_order_screenshot"
          ? `以下共 ${body.images.length} 张图片属于同一笔生鲜/买菜 App 长订单的连续截图，请按顺序联合提取全部食品食材并自动去除重叠部分的重复商品行，输出严格合法 JSON。`
          : `以下共 ${body.images.length} 张图片属于同一张超长超市小票的分段照片，请按顺序联合提取全部食品食材并自动去除相邻照片衔接处重叠的重复商品行，输出严格合法 JSON。`
        : body.sourceType === "app_order_screenshot"
          ? "请从这张生鲜/买菜 App 订单截图中提取全部食品食材清单并输出严格合法 JSON。"
          : "请从这张超市小票照片中提取全部食品食材清单并输出严格合法 JSON。";

    const messages: GatewayChatMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: body.userPrompt ?? defaultUserPrompt },
          ...body.images.map((img) => ({
            type: "image" as const,
            data: img.data,
            mimeType: img.mimeType,
          })),
        ],
      },
    ];

    const estInputTokens = estimateChatRequestInputTokens(
      body.systemPrompt ?? DEFAULT_RECEIPT_SYSTEM_PROMPT,
      messages,
    );

    const lease: TokenRateLease | null = await rateLimiter.checkAndReserve({
      userId: meta.userId,
      estimatedTokens: estInputTokens,
    });

    const startedAt = performance.now();
    try {
      const res = await providerPool.completeChatText({
        operation: "vision",
        systemPrompt: body.systemPrompt ?? DEFAULT_RECEIPT_SYSTEM_PROMPT,
        messages,
        model: body.model,
        temperature: body.temperature ?? 0.1,
        maxTokens: body.maxTokens ?? 16_384,
        samplingParams: {
          response_format: { type: "json_object" },
          ...(body.samplingParams ?? {}),
        },
        signal: c.req.raw.signal,
      });

      const parsedJson = extractJsonObject(res.value.text);
      await lease?.settle(res.usage.totalTokens).catch(() => {});

      const usageView = await recordUsage({
        requestId: meta.requestId,
        correlationId: meta.correlationId,
        traceId: meta.traceId,
        userId: meta.userId,
        operation: "vision",
        provider: res.provider,
        model: res.model,
        fallbackUsed: res.fallbackUsed,
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        cacheReadTokens: res.usage.cacheReadTokens,
        ttftMs: res.ttftMs,
        durationMs: res.durationMs,
        status: "ok",
        errorCode: null,
      });

      return c.json({
        data: parsedJson,
        provider: res.provider,
        model: res.model,
        fallbackUsed: res.fallbackUsed,
        usage: usageView,
      });
    } catch (err) {
      await lease?.release().catch(() => {});
      const formatted = formatErrorResponse(err);
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      await recordUsage({
        requestId: meta.requestId,
        correlationId: meta.correlationId,
        traceId: meta.traceId,
        userId: meta.userId,
        operation: "vision",
        provider: providerPool.getProviders()[0]?.id ?? "unknown",
        model:
          body.model ??
          providerPool.getProviders()[0]?.visionModel ??
          providerPool.getProviders()[0]?.chatModel ??
          "unknown",
        fallbackUsed: false,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        ttftMs: null,
        durationMs,
        status: "error",
        errorCode: formatted.code,
      }).catch(() => {});
      throw err;
    }
  });

  app.post("/internal/v1/summarize", async (c) => {
    const meta = getRequestMetadata(c, ids);
    const body = SummarizeRequestSchema.parse(await c.req.json());

    const messages: GatewayChatMessage[] =
      body.messages && body.messages.length > 0
        ? body.messages.map((m) => ({ role: m.role, content: m.content }))
        : body.userPrompt
          ? [{ role: "user", content: body.userPrompt }]
          : [];

    if (messages.length === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "summarize 请求必须提供 userPrompt 或 messages。",
        statusCode: 400,
        retryable: false,
      });
    }

    const estInputTokens = estimateChatRequestInputTokens(
      body.systemPrompt ?? DEFAULT_SUMMARIZER_SYSTEM_PROMPT,
      messages,
    );

    const lease = await rateLimiter.checkAndReserve({
      userId: meta.userId,
      estimatedTokens: estInputTokens,
    });

    const startedAt = performance.now();
    try {
      const res = await providerPool.completeChatText({
        operation: "summarize",
        systemPrompt: body.systemPrompt ?? DEFAULT_SUMMARIZER_SYSTEM_PROMPT,
        messages,
        model: body.model,
        temperature: body.temperature ?? 0.1,
        maxTokens: body.maxTokens ?? 2_048,
        samplingParams: {
          response_format: { type: "json_object" },
        },
        signal: c.req.raw.signal,
      });

      const parsedJson = extractJsonObject(res.value.text);
      const result = ContextCompactionResultSchema.parse(parsedJson);
      await lease?.settle(res.usage.totalTokens).catch(() => {});

      const usageView = await recordUsage({
        requestId: meta.requestId,
        correlationId: meta.correlationId,
        traceId: meta.traceId,
        userId: meta.userId,
        operation: "summarize",
        provider: res.provider,
        model: res.model,
        fallbackUsed: res.fallbackUsed,
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        cacheReadTokens: res.usage.cacheReadTokens,
        ttftMs: res.ttftMs,
        durationMs: res.durationMs,
        status: "ok",
        errorCode: null,
      });

      return c.json({
        result,
        provider: res.provider,
        model: res.model,
        fallbackUsed: res.fallbackUsed,
        usage: {
          ...usageView,
          creditsCharged: 0,
        },
      });
    } catch (err) {
      await lease?.release().catch(() => {});
      const formatted = formatErrorResponse(err);
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      await recordUsage({
        requestId: meta.requestId,
        correlationId: meta.correlationId,
        traceId: meta.traceId,
        userId: meta.userId,
        operation: "summarize",
        provider: providerPool.getProviders()[0]?.id ?? "unknown",
        model:
          body.model ??
          providerPool.getProviders()[0]?.summarizeModel ??
          providerPool.getProviders()[0]?.chatModel ??
          "unknown",
        fallbackUsed: false,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        ttftMs: null,
        durationMs,
        status: "error",
        errorCode: formatted.code,
      }).catch(() => {});
      throw err;
    }
  });

  app.post("/internal/v1/embeddings", async (c) => {
    const meta = getRequestMetadata(c, ids);
    const body = EmbeddingsRequestSchema.parse(await c.req.json());

    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    const estInputTokens = Math.max(
      1,
      inputs.reduce((sum, item) => sum + estimateTokens(item), 0),
    );

    const lease = await rateLimiter.checkAndReserve({
      userId: meta.userId,
      estimatedTokens: estInputTokens,
    });

    const startedAt = performance.now();
    try {
      const res = await providerPool.createEmbeddings({
        input: body.input,
        model: body.model,
        dimensions: body.dimensions,
        signal: c.req.raw.signal,
      });

      await lease?.settle(res.usage.totalTokens).catch(() => {});

      const usageView = await recordUsage({
        requestId: meta.requestId,
        correlationId: meta.correlationId,
        traceId: meta.traceId,
        userId: meta.userId,
        operation: "embedding",
        provider: res.provider,
        model: res.model,
        fallbackUsed: res.fallbackUsed,
        inputTokens: res.usage.inputTokens,
        outputTokens: 0,
        cacheReadTokens: res.usage.cacheReadTokens,
        ttftMs: res.ttftMs,
        durationMs: res.durationMs,
        status: "ok",
        errorCode: null,
      });

      return c.json({
        embeddings: res.value.embeddings,
        provider: res.provider,
        model: res.model,
        fallbackUsed: res.fallbackUsed,
        usage: usageView,
      });
    } catch (err) {
      await lease?.release().catch(() => {});
      const formatted = formatErrorResponse(err);
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      await recordUsage({
        requestId: meta.requestId,
        correlationId: meta.correlationId,
        traceId: meta.traceId,
        userId: meta.userId,
        operation: "embedding",
        provider: providerPool.getProviders()[0]?.id ?? "unknown",
        model:
          body.model ??
          providerPool.getProviders()[0]?.embeddingModel ??
          "text-embedding-3-small",
        fallbackUsed: false,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        ttftMs: null,
        durationMs,
        status: "error",
        errorCode: formatted.code,
      }).catch(() => {});
      throw err;
    }
  });

  return {
    app,
    providerPool,
    pricing,
    rateLimiter,
    logSink,
    beginShutdown,
  };
}
