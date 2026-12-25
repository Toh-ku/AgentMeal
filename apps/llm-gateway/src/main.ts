import { serve } from "@hono/node-server";
import { StdoutJsonLogSink, redact } from "@agent-meal/core";
import {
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
} from "@agent-meal/adapters";
import { createLlmGatewayApp } from "./app.js";
import {
  LLM_PROVIDERS_INVALIDATION_CHANNEL,
  ProviderPool,
} from "./provider-pool.js";

function parseOptionalPositiveInt(raw?: string): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
}

const port = Number(process.env.PORT ?? process.env.LLM_GATEWAY_PORT ?? "4000");
const hostname = process.env.HOST?.trim() || "0.0.0.0";

const logSink = new StdoutJsonLogSink({ defaultService: "llm-gateway" });
const pgPools = createPgPools();
const txManager = new PgTransactionManager(pgPools);
const usageLedger = new PgLlmUsageLedgerRepository(txManager);
const cipher = new SecretEnvelopeCipher();
const secretStore = cipher.hasCurrentMasterKey()
  ? new PgSystemSecretStore(txManager, cipher)
  : undefined;

const redis = createRedisClient();
const pubSub = new RedisPubSub();
const requestRateLimiter = new RedisSlidingWindowRateLimiter(redis, {
  keyPrefix: "gw:ratelimit:req:",
});

const providerPool = new ProviderPool({
  secretStore,
  logSink,
});

if (process.env.RUN_MIGRATIONS === "1") {
  await runPgMigrations(pgPools.systemPool);
}
await providerPool.reloadFromSecretStore();

const unsubscribeSecrets = await pubSub.subscribe(
  LLM_PROVIDERS_INVALIDATION_CHANNEL,
  () => {
    void providerPool.reloadFromSecretStore();
  },
);

const gateway = createLlmGatewayApp({
  providerPool,
  usageLedger,
  requestRateLimiter,
  redis,
  rateLimitConfig: {
    requestsPerWindow: parseOptionalPositiveInt(
      process.env.LLM_GATEWAY_RATE_LIMIT_REQUESTS,
    ),
    tokensPerWindow: parseOptionalPositiveInt(
      process.env.LLM_GATEWAY_RATE_LIMIT_TOKENS,
    ),
    windowMs:
      parseOptionalPositiveInt(process.env.LLM_GATEWAY_RATE_LIMIT_WINDOW_MS) ??
      60_000,
  },
  checkPostgres: async () => {
    try {
      await pgPools.systemPool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  },
  checkRedis: () => pingRedis(redis),
  logSink,
});

const httpServer = serve(
  {
    fetch: gateway.app.fetch,
    hostname,
    port,
  },
  (info) => {
    void logSink.write({
      level: "info",
      code: "LLM_GATEWAY_STARTED",
      message: `AgentMeal LLM Gateway listening on http://${hostname}:${info.port}`,
      providerCount: providerPool.getProviders().length,
    });
  },
);

let shuttingDown = false;
const gracefulShutdown = async (signal: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;

  await logSink.write({
    level: "info",
    code: "LLM_GATEWAY_SHUTDOWN_START",
    message: `收到退出信号 ${signal}，开始优雅排空在途请求`,
  });

  const closeHttp = new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });

  await Promise.all([closeHttp, gateway.beginShutdown(10_000)]);
  await unsubscribeSecrets().catch(() => {});
  await pubSub.close().catch(() => {});
  await redis.quit().catch(() => {});
  await pgPools.close().catch(() => {});
  process.exit(exitCode);
};

process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT", 0);
});
process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM", 0);
});
process.on("unhandledRejection", (reason) => {
  void logSink.write({
    level: "error",
    code: "UNHANDLED_REJECTION",
    error: redact(reason),
  });
});
process.on("uncaughtException", (err) => {
  void logSink.write({
    level: "error",
    code: "UNCAUGHT_EXCEPTION",
    error: redact(err),
  });
  void gracefulShutdown("uncaughtException", 1);
});
