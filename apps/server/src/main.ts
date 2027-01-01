import { serve } from "@hono/node-server";
import { StdoutJsonLogSink, redact } from "@agent-meal/core";
import {
  GatewayClient,
  KafkaEventBus,
  MinioObjectStorage,
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgOutboxRepository,
  PgReceiptJobRepository,
  PgTransactionManager,
  RedisDistributedLock,
  RedisEmailVerificationStore,
  RedisIdempotencyStore,
  RedisPubSub,
  RedisSessionCache,
  RedisSlidingWindowRateLimiter,
  SecretEnvelopeCipher,
  createEmailSenderFromEnv,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
} from "@agent-meal/adapters";
import { createServerApp } from "./app.js";
import { createRedisConversationRunStore } from "./conversation-coordinator.js";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST?.trim() || "0.0.0.0";

const logSink = new StdoutJsonLogSink({ defaultService: "server" });
const pgPools = createPgPools();
const txManager = new PgTransactionManager(pgPools);

const secretCipher = new SecretEnvelopeCipher();
const controlRepo = new PgControlRepository(txManager);
const creditRepo = new PgCreditRepository(txManager);
const outboxRepo = new PgOutboxRepository(txManager);
const receiptJobRepo = new PgReceiptJobRepository(txManager);
const llmUsageRepo = new PgLlmUsageLedgerRepository(txManager);

const redis = createRedisClient();
const pubSub = new RedisPubSub();
const distributedLock = new RedisDistributedLock(redis);
const rateLimiter = new RedisSlidingWindowRateLimiter(redis);
const idempotencyStore = new RedisIdempotencyStore(redis);
const sessionCache = new RedisSessionCache(redis);
const emailVerificationStore = new RedisEmailVerificationStore(redis);
const emailSender = createEmailSenderFromEnv();
const conversationRunStore = createRedisConversationRunStore(redis);

const objectStorage = new MinioObjectStorage();
const eventBus = new KafkaEventBus({
  clientId: process.env.KAFKA_CLIENT_ID ?? "agentmeal-server",
});
const gatewayClient = new GatewayClient({
  gatewayUrl: process.env.LLM_GATEWAY_URL ?? "http://localhost:4000",
  internalToken: process.env.LLM_GATEWAY_INTERNAL_TOKEN ?? "",
});

const server = createServerApp({
  trustProxy: process.env.AGENTMEAL_TRUST_PROXY === "1",
  pgPools,
  txManager,
  controlRepo,
  creditRepo,
  outboxRepo,
  receiptJobRepo,
  llmUsageRepo,
  tenantReposFactory: (userId) =>
    createPgTenantRepositories(txManager, userId, {
      pubSub,
      cipher: secretCipher,
    }),
  objectStorage,
  eventBus,
  distributedLock,
  rateLimiter,
  idempotencyStore,
  sessionCache,
  emailVerificationStore,
  emailSender,
  pubSub,
  conversationRunStore,
  gatewayClient,
  logSink,
  checkPostgres: async () => {
    try {
      await pgPools.ping();
      return true;
    } catch {
      return false;
    }
  },
  checkRedis: () => pingRedis(redis),
  checkKafka: () => eventBus.checkHealth(),
  checkS3: () => objectStorage.checkHealth(),
  onClose: async () => {
    await pubSub.close().catch(() => {});
    await redis.quit().catch(() => {});
    await eventBus.close().catch(() => {});
    await pgPools.close().catch(() => {});
  },
});

await server.ready;

const httpServer = serve(
  {
    fetch: server.app.fetch,
    hostname,
    port,
  },
  async (info) => {
    await logSink.write({
      level: "info",
      code: "SERVER_STARTED",
      message: `AgentMeal stateless Core API listening on http://${hostname}:${info.port}`,
      registrationEnabled: server.authService.isRegistrationEnabled(),
      emailVerificationRequired:
        server.authService.isEmailVerificationRequired(),
      emailProvider: emailSender?.providerName ?? null,
      hasSecretsMasterKey: server.hasSecretsMasterKey,
    });
  },
);

let shuttingDown = false;
const gracefulShutdown = async (signal: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;

  await logSink.write({
    level: "info",
    code: "SERVER_SHUTDOWN_START",
    message: `收到退出信号 ${signal}，开始优雅排空在途请求`,
  });

  const closeHttp = new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });

  await Promise.all([closeHttp, server.beginShutdown(10_000)]);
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
