import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { LlmUsageLedger } from "@agent-meal/protocol";
import { StdoutJsonLogSink } from "@agent-meal/core";
import {
  PgControlRepository,
  PgLlmUsageLedgerRepository,
  PgSystemSecretStore,
  PgTransactionManager,
  RedisPubSub,
  RedisSlidingWindowRateLimiter,
  SecretEnvelopeCipher,
  createPgPools,
  createRedisClient,
  pingRedis,
  runPgMigrations,
  type PgPools,
} from "@agent-meal/adapters";
import {
  LLM_PROVIDERS_INVALIDATION_CHANNEL,
  PricingCalculator,
  ProviderPool,
  SlidingWindowCircuitBreaker,
  createLlmGatewayApp,
  type GatewayProviderConfig,
} from "../src/index.js";
import { MockLlmServer } from "../../../test/helpers/mock-llm-server.js";

const INTERNAL_TOKEN = "gw-internal-test-secret-token-2026";
const USER_ID = "usr_cc11223344556677";

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

function parseSsePayload(raw: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) continue;
    const rawData = dataLines.join("\n");
    let parsed: unknown = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      // keep raw string
    }
    events.push({ event: eventName, data: parsed });
  }
  return events;
}

describe("LLM Gateway routing, circuit breaker, rate limit & usage ledger integration", () => {
  let pools: PgPools;
  let txManager: PgTransactionManager;
  let controlRepo: PgControlRepository;
  let usageLedger: PgLlmUsageLedgerRepository;
  let redis: ReturnType<typeof createRedisClient>;
  let mockLlm: MockLlmServer;

  beforeAll(async () => {
    pools = createPgPools();
    txManager = new PgTransactionManager(pools);
    controlRepo = new PgControlRepository(txManager);
    usageLedger = new PgLlmUsageLedgerRepository(txManager);
    redis = createRedisClient();
    mockLlm = new MockLlmServer();

    await pools.ping();
    await runPgMigrations(pools.systemPool);
    expect(await pingRedis(redis)).toBe(true);
    await mockLlm.start(0);
  });

  afterAll(async () => {
    await pools.systemPool.query(
      "DELETE FROM llm_usage_ledger WHERE user_id = $1",
      [USER_ID],
    );
    await pools.systemPool.query("DELETE FROM users WHERE id = $1", [USER_ID]);
    await mockLlm.stop();
    await redis.quit();
    await pools.close();
  });

  beforeEach(async () => {
    mockLlm.reset();
    await pools.systemPool.query(
      "DELETE FROM llm_usage_ledger WHERE user_id = $1",
      [USER_ID],
    );
    await pools.systemPool.query("DELETE FROM users WHERE id = $1", [USER_ID]);
    const now = "2026-12-25T10:00:00.000Z";
    await controlRepo.createUser({
      id: USER_ID,
      username: "gw_test_user",
      passwordHash: "scrypt$00$00",
      role: "user",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });

  function buildProviders(
    overrides?: Partial<GatewayProviderConfig>,
  ): GatewayProviderConfig[] {
    return [
      {
        id: "primary",
        priority: 0,
        enabled: true,
        api: "openai-completions",
        baseUrl: mockLlm.providerBaseUrl("primary"),
        apiKey: "sk-primary-secret-key-should-be-redacted",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        summarizeModel: "deepseek-chat",
        embeddingModel: "text-embedding-3-small",
        timeoutMs: overrides?.timeoutMs ?? 2_000,
      },
      {
        id: "backup",
        priority: 1,
        enabled: true,
        api: "openai-completions",
        baseUrl: mockLlm.providerBaseUrl("backup"),
        apiKey: "sk-backup-secret-key-should-be-redacted",
        chatModel: "gpt-4o-mini",
        visionModel: "gpt-4o-mini",
        summarizeModel: "gpt-4o-mini",
        embeddingModel: "text-embedding-3-small",
        timeoutMs: overrides?.timeoutMs ?? 2_000,
      },
    ];
  }

  async function fetchLedgerByCorrelation(
    correlationId: string,
  ): Promise<LlmUsageLedger[]> {
    const res = await pools.systemPool.query<{
      id: string;
      request_id: string;
      correlation_id: string | null;
      trace_id: string;
      user_id: string;
      operation: LlmUsageLedger["operation"];
      provider: string;
      model: string;
      fallback_used: boolean;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      ttft_ms: number | null;
      duration_ms: number;
      cost_usd: string | number;
      credits_charged: string | number;
      status: LlmUsageLedger["status"];
      error_code: string | null;
      created_at: Date | string;
    }>(
      `SELECT id, request_id, correlation_id, trace_id, user_id, operation,
              provider, model, fallback_used, input_tokens, output_tokens,
              cache_read_tokens, ttft_ms, duration_ms, cost_usd, credits_charged,
              status, error_code, created_at
       FROM llm_usage_ledger
       WHERE correlation_id = $1
       ORDER BY created_at ASC`,
      [correlationId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      requestId: r.request_id,
      correlationId: r.correlation_id,
      traceId: r.trace_id,
      userId: r.user_id,
      operation: r.operation,
      provider: r.provider,
      model: r.model,
      fallbackUsed: r.fallback_used,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      ttftMs: r.ttft_ms === null ? null : Number(r.ttft_ms),
      durationMs: Number(r.duration_ms),
      costUsd: Number(r.cost_usd),
      creditsCharged: Number(r.credits_charged),
      status: r.status,
      errorCode: r.error_code,
      createdAt:
        r.created_at instanceof Date
          ? r.created_at.toISOString()
          : String(r.created_at),
    }));
  }

  it("enforces X-Internal-Token 401/403, serves /healthz and /readyz, and transitions to 503 on drain", async () => {
    const gw = createLlmGatewayApp({
      internalToken: INTERNAL_TOKEN,
      providerPool: new ProviderPool({ providers: buildProviders() }),
      usageLedger,
      checkPostgres: async () => {
        await pools.systemPool.query("SELECT 1");
        return true;
      },
      checkRedis: () => pingRedis(redis),
    });

    const healthRes = await gw.app.request("/healthz");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, status: "healthy" });

    const readyRes = await gw.app.request("/readyz");
    expect(readyRes.status).toBe(200);
    expect(await readyRes.json()).toMatchObject({
      ok: true,
      status: "ready",
      checks: { postgres: "ok", redis: "ok" },
    });

    // Missing token -> 401
    const missingRes = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "你好" }],
      }),
    });
    expect(missingRes.status).toBe(401);
    expect(await missingRes.json()).toMatchObject({
      error: { code: "UNAUTHORIZED" },
    });

    // Wrong token -> 403
    const invalidRes = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": "wrong-token",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "你好" }],
      }),
    });
    expect(invalidRes.status).toBe(403);
    expect(await invalidRes.json()).toMatchObject({
      error: { code: "FORBIDDEN" },
    });

    // During shutdown drain -> /readyz returns 503
    await gw.beginShutdown(50);
    const drainingRes = await gw.app.request("/readyz");
    expect(drainingRes.status).toBe(503);
  });

  it("streams SSE deltas & tool_calls, measures TTFT, redacts logs, and records accurate llm_usage_ledger", async () => {
    const logLines: string[] = [];
    const logSink = new StdoutJsonLogSink({
      defaultService: "llm-gateway",
      stream: {
        write(chunk: string, cb?: () => void) {
          logLines.push(chunk);
          cb?.();
          return true;
        },
      },
    });

    const gw = createLlmGatewayApp({
      internalToken: INTERNAL_TOKEN,
      providerPool: new ProviderPool({
        providers: buildProviders(),
        logSink,
      }),
      usageLedger,
      logSink,
    });

    mockLlm.queueResponse("primary", {
      textChunks: ["我来帮您", "查一下冰箱。"],
      chunkDelayMs: 5,
      toolCalls: [
        {
          id: "call_inv_1",
          name: "inventory_search",
          arguments: { query: "鸡蛋" },
          argChunkSize: 8,
        },
      ],
      usage: {
        prompt_tokens: 1_000,
        completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 400 },
      },
    });

    const runId = uid("run");
    const traceId = uid("trc");
    const requestId = uid("req");

    const res = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Trace-Id": traceId,
        "X-Request-Id": requestId,
        "X-Correlation-Id": runId,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        systemPrompt: "你是食材管家",
        messages: [{ role: "user", content: "冰箱里还有鸡蛋吗？" }],
        tools: [
          {
            name: "inventory_search",
            description: "搜索库存",
            parameters: { type: "object", properties: { query: { type: "string" } } },
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const sseText = await res.text();
    const events = parseSsePayload(sseText);

    const deltas = events
      .filter((e) => e.event === "delta")
      .map((e) => (e.data as { delta: string }).delta);
    expect(deltas).toEqual(["我来帮您", "查一下冰箱。"]);

    const toolCalls = events.filter((e) => e.event === "tool_call");
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.data).toEqual({
      id: "call_inv_1",
      name: "inventory_search",
      arguments: { query: "鸡蛋" },
    });

    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeDefined();
    const doneData = doneEvt!.data as {
      provider: string;
      model: string;
      fallbackUsed: boolean;
      stopReason: string;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        ttftMs: number;
        costUsd: number;
        creditsCharged: number;
      };
    };
    expect(doneData.provider).toBe("primary");
    expect(doneData.model).toBe("deepseek-chat");
    expect(doneData.fallbackUsed).toBe(false);
    expect(doneData.stopReason).toBe("toolUse");
    expect(doneData.usage.inputTokens).toBe(1000);
    expect(doneData.usage.outputTokens).toBe(200);
    expect(doneData.usage.cacheReadTokens).toBe(400);
    expect(doneData.usage.ttftMs).toBeGreaterThanOrEqual(0);

    // Pricing check for deepseek-chat:
    // (600 * 0.27 + 400 * 0.07 + 200 * 1.1) / 1_000_000 = (162 + 28 + 220) / 1_000_000 = 0.00041 USD
    // credits = ceil(0.00041 * 100_000) = 41
    expect(doneData.usage.costUsd).toBeCloseTo(0.00041, 8);
    expect(doneData.usage.creditsCharged).toBe(41);

    const rows = await fetchLedgerByCorrelation(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requestId,
      correlationId: runId,
      traceId,
      userId: USER_ID,
      operation: "chat",
      provider: "primary",
      model: "deepseek-chat",
      fallbackUsed: false,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 400,
      creditsCharged: 41,
      status: "ok",
      errorCode: null,
    });
    expect(rows[0]!.ttftMs).not.toBeNull();
    expect(await usageLedger.sumCreditsByCorrelationId(runId)).toBe(41);

    // TraceContext & secret redaction in stdout logs
    const joinedLogs = logLines.join("");
    expect(joinedLogs).toContain(traceId);
    expect(joinedLogs).toContain(requestId);
    expect(joinedLogs).not.toContain("sk-primary-secret-key-should-be-redacted");
  });

  it("trips sliding-window circuit breaker on primary 429/500, falls back to backup, and recovers after cooldown", async () => {
    const breaker = new SlidingWindowCircuitBreaker({
      failureThreshold: 2,
      windowMs: 30_000,
      openDurationMs: 120,
      halfOpenSuccessThreshold: 1,
    });
    const pool = new ProviderPool({
      providers: buildProviders(),
      circuitBreaker: breaker,
    });
    const gw = createLlmGatewayApp({
      internalToken: INTERNAL_TOKEN,
      providerPool: pool,
      usageLedger,
    });

    // Inject 429 then 500 on primary
    mockLlm.injectFault("primary", { statusCode: 429 });
    mockLlm.setDefaultResponse("backup", {
      textChunks: ["备选模型回复"],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    const corr1 = uid("run_fb");
    const res1 = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": corr1,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "第一轮降级" }],
      }),
    });
    expect(res1.status).toBe(200);
    const ev1 = parseSsePayload(await res1.text());
    expect(ev1.find((e) => e.event === "done")?.data).toMatchObject({
      provider: "backup",
      model: "gpt-4o-mini",
      fallbackUsed: true,
    });
    // Still CLOSED after 1 failure (threshold = 2)
    expect(breaker.getStatus("primary").state).toBe("CLOSED");

    // Second failure with 500 trips circuit breaker OPEN
    mockLlm.injectFault("primary", { statusCode: 500 });
    const corr2 = uid("run_fb");
    const res2 = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": corr2,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "第二轮触发熔断" }],
      }),
    });
    expect(res2.status).toBe(200);
    const ev2 = parseSsePayload(await res2.text());
    expect(ev2.find((e) => e.event === "done")?.data).toMatchObject({
      provider: "backup",
      fallbackUsed: true,
    });
    expect(breaker.getStatus("primary").state).toBe("OPEN");

    // Third request while OPEN skips primary completely
    const primaryHitsBefore = mockLlm.getRequests("primary").length;
    const corr3 = uid("run_fb");
    const res3 = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": corr3,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "熔断打开期直连备选" }],
      }),
    });
    expect(res3.status).toBe(200);
    await res3.text();
    expect(mockLlm.getRequests("primary").length).toBe(primaryHitsBefore);

    const ledgerRows = await fetchLedgerByCorrelation(corr3);
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]).toMatchObject({
      provider: "backup",
      model: "gpt-4o-mini",
      fallbackUsed: true,
      status: "ok",
    });

    // Clear fault & wait for openDurationMs -> HALF_OPEN probe succeeds -> CLOSED
    mockLlm.clearFault("primary");
    mockLlm.queueResponse("primary", {
      textChunks: ["主模型已恢复"],
      usage: { prompt_tokens: 80, completion_tokens: 20 },
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(breaker.getStatus("primary").state).toBe("HALF_OPEN");

    const corr4 = uid("run_recover");
    const res4 = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": corr4,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "探测恢复" }],
      }),
    });
    expect(res4.status).toBe(200);
    const ev4 = parseSsePayload(await res4.text());
    expect(ev4.find((e) => e.event === "done")?.data).toMatchObject({
      provider: "primary",
      fallbackUsed: false,
    });
    expect(breaker.getStatus("primary").state).toBe("CLOSED");
  });

  it("falls back on upstream timeout/hang and estimates tokens when upstream omits usage", async () => {
    const gw = createLlmGatewayApp({
      internalToken: INTERNAL_TOKEN,
      providerPool: new ProviderPool({
        providers: buildProviders({ timeoutMs: 80 }),
      }),
      usageLedger,
    });

    mockLlm.injectFault("primary", { hang: true });
    mockLlm.queueResponse("backup", {
      textChunks: ["超时降级成功"],
      omitUsage: true,
    });

    const corr = uid("run_timeout");
    const res = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": corr,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "测试超时降级与兜底Token估算" }],
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSsePayload(await res.text());
    const done = events.find((e) => e.event === "done")?.data as {
      provider: string;
      fallbackUsed: boolean;
      usage: { inputTokens: number; outputTokens: number; creditsCharged: number };
    };
    expect(done.provider).toBe("backup");
    expect(done.fallbackUsed).toBe(true);
    expect(done.usage.inputTokens).toBeGreaterThan(0);
    expect(done.usage.outputTokens).toBeGreaterThan(0);
    expect(done.usage.creditsCharged).toBeGreaterThanOrEqual(1);
  });

  it("enforces Redis token-level sliding-window rate limits", async () => {
    const ns = `gwtest:${crypto.randomUUID()}:`;
    const gw = createLlmGatewayApp({
      internalToken: INTERNAL_TOKEN,
      providerPool: new ProviderPool({ providers: buildProviders() }),
      usageLedger,
      requestRateLimiter: new RedisSlidingWindowRateLimiter(redis, {
        keyPrefix: `${ns}req:`,
      }),
      redis,
      rateLimitConfig: {
        requestsPerWindow: 20,
        tokensPerWindow: 220,
        windowMs: 5_000,
        tokenKeyPrefix: `${ns}tok:`,
      },
    });

    mockLlm.setDefaultResponse("primary", {
      textChunks: ["好的"],
      usage: { prompt_tokens: 150, completion_tokens: 40 },
    });

    const first = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "第一条短消息" }],
      }),
    });
    expect(first.status).toBe(200);
    await first.text();

    // 190 tokens already consumed in window; second prompt pushes estimated total > 220 -> 429 RATE_LIMITED
    const second = await gw.app.request("/internal/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        messages: [
          {
            role: "user",
            content: "这是一条稍微长一点的消息用来触发滑动窗口的令牌上限限流校验测试。",
          },
        ],
      }),
    });
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({
      error: { code: "RATE_LIMITED", retryable: true },
    });
  });

  it("handles /vision/extract, /embeddings, and /summarize (recording creditsCharged = 0 for summarize)", async () => {
    const gw = createLlmGatewayApp({
      internalToken: INTERNAL_TOKEN,
      providerPool: new ProviderPool({ providers: buildProviders() }),
      pricing: new PricingCalculator(),
      usageLedger,
    });

    // 1. Vision extract
    const visionJobId = uid("rjob");
    mockLlm.queueResponse("primary", {
      json: {
        purchasedAt: "2026-12-25",
        items: [
          {
            rawText: "鲜鸡蛋 1盒",
            name: "鸡蛋",
            category: "egg_dairy",
            quantity: 1,
            unit: "盒",
            location: "fridge",
            estimatedShelfLifeDays: 14,
            confidence: 0.95,
            isFood: true,
          },
        ],
      },
      usage: { prompt_tokens: 500, completion_tokens: 120 },
    });

    const visionRes = await gw.app.request("/internal/v1/vision/extract", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": visionJobId,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        images: [
          {
            data: Buffer.from("fake-jpeg").toString("base64"),
            mimeType: "image/jpeg",
          },
        ],
        sourceType: "receipt_photo",
      }),
    });
    expect(visionRes.status).toBe(200);
    const visionJson = (await visionRes.json()) as {
      data: { purchasedAt: string; items: unknown[] };
      provider: string;
      model: string;
      fallbackUsed: boolean;
      usage: { creditsCharged: number; inputTokens: number; outputTokens: number };
    };
    expect(visionJson.provider).toBe("primary");
    expect(visionJson.model).toBe("deepseek-flash");
    expect(visionJson.fallbackUsed).toBe(false);
    expect(visionJson.data.items).toHaveLength(1);
    expect(visionJson.usage.creditsCharged).toBeGreaterThan(0);

    // 2. Summarize -> MUST record creditsCharged = 0 in llm_usage_ledger
    const sumCorr = uid("comp");
    mockLlm.queueResponse("primary", {
      json: {
        confirmedDecisions: ["今晚做番茄炒蛋"],
        rejectedOptions: ["红烧肉"],
        mentionedFacts: ["家里有6个鸡蛋"],
        openQuestions: [],
      },
      usage: { prompt_tokens: 2000, completion_tokens: 300 },
    });

    const sumRes = await gw.app.request("/internal/v1/summarize", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": sumCorr,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({
        userPrompt: "请总结刚才关于晚餐的讨论。",
      }),
    });
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as {
      result: { confirmedDecisions: string[] };
      usage: { costUsd: number; creditsCharged: number; inputTokens: number };
    };
    expect(sumJson.result.confirmedDecisions).toEqual(["今晚做番茄炒蛋"]);
    expect(sumJson.usage.costUsd).toBeGreaterThan(0);
    expect(sumJson.usage.creditsCharged).toBe(0);

    const sumLedgerRows = await fetchLedgerByCorrelation(sumCorr);
    expect(sumLedgerRows).toHaveLength(1);
    expect(sumLedgerRows[0]).toMatchObject({
      operation: "summarize",
      inputTokens: 2000,
      outputTokens: 300,
      creditsCharged: 0,
      status: "ok",
    });
    expect(sumLedgerRows[0]!.costUsd).toBeGreaterThan(0);
    expect(await usageLedger.sumCreditsByCorrelationId(sumCorr)).toBe(0);

    // 3. Embeddings
    const embCorr = uid("emb");
    mockLlm.queueResponse("primary", {
      embeddings: [[0.11, 0.22, 0.33]],
      usage: { prompt_tokens: 15, completion_tokens: 0 },
    });

    const embRes = await gw.app.request("/internal/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": INTERNAL_TOKEN,
        "X-Correlation-Id": embCorr,
        "X-User-Id": USER_ID,
      },
      body: JSON.stringify({ input: "番茄炒蛋" }),
    });
    expect(embRes.status).toBe(200);
    const embJson = (await embRes.json()) as {
      embeddings: number[][];
      provider: string;
      model: string;
      usage: { inputTokens: number };
    };
    expect(embJson.embeddings).toEqual([[0.11, 0.22, 0.33]]);
    expect(embJson.usage.inputTokens).toBe(15);
  });

  it("supports MockLlmServer HTTP control routes and ProviderPool hot-reload from system_secrets + Redis Pub/Sub", async () => {
    const testMasterKey =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const cipher = new SecretEnvelopeCipher({ masterKey: testMasterKey });
    const secretStore = new PgSystemSecretStore(txManager, cipher);
    const pubSub = new RedisPubSub();
    const channel = `${LLM_PROVIDERS_INVALIDATION_CHANNEL}:${crypto.randomUUID()}`;

    try {
      await secretStore.set(
        JSON.stringify({
          providers: [
            {
              id: "primary",
              priority: 0,
              baseUrl: mockLlm.providerBaseUrl("primary"),
              apiKey: "sk-secret-v1",
              chatModel: "deepseek-chat",
            },
          ],
        }),
        "2026-12-25T10:05:00.000Z",
      );

      const pool = new ProviderPool({ secretStore });
      expect(await pool.reloadFromSecretStore()).toBe(true);
      expect(pool.getProviders().map((p) => p.id)).toEqual(["primary"]);

      const unsub = await pubSub.subscribe(channel, () => {
        void pool.reloadFromSecretStore();
      });

      // Update system_secrets and trigger invalidation via Redis Pub/Sub
      await secretStore.set(
        JSON.stringify({
          providers: [
            {
              id: "backup",
              priority: 0,
              baseUrl: mockLlm.providerBaseUrl("backup"),
              apiKey: "sk-secret-v2",
              chatModel: "gpt-4o-mini",
            },
          ],
        }),
        "2026-12-25T10:06:00.000Z",
      );
      await pubSub.publish(channel, JSON.stringify({ updated: true }));

      const deadline = Date.now() + 3_000;
      while (
        pool.getProviders()[0]?.id !== "backup" &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await unsub();
      expect(pool.getProviders().map((p) => p.id)).toEqual(["backup"]);

      // Verify MockLlmServer HTTP control routes
      const queueRes = await fetch(`${mockLlm.baseUrl}/_control/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "backup",
          response: {
            textChunks: ["HTTP控制队列响应"],
            usage: { prompt_tokens: 40, completion_tokens: 10 },
          },
        }),
      });
      expect(queueRes.status).toBe(200);

      const gw = createLlmGatewayApp({
        internalToken: INTERNAL_TOKEN,
        providerPool: pool,
        usageLedger,
      });
      const chatRes = await gw.app.request("/internal/v1/chat/stream", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": INTERNAL_TOKEN,
          "X-User-Id": USER_ID,
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "HTTP控制接口测试" }],
        }),
      });
      expect(chatRes.status).toBe(200);
      const sse = parseSsePayload(await chatRes.text());
      expect(sse.find((e) => e.event === "delta")?.data).toEqual({
        delta: "HTTP控制队列响应",
      });

      const reqsRes = await fetch(`${mockLlm.baseUrl}/_control/requests`);
      const reqsBody = (await reqsRes.json()) as { requests: unknown[] };
      expect(reqsBody.requests.length).toBeGreaterThanOrEqual(1);
    } finally {
      await secretStore.delete().catch(() => {});
      await pubSub.close().catch(() => {});
    }
  });
});
