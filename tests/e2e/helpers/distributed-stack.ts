import crypto from "node:crypto";
import type {
  Clock,
  CompactionConfig,
  EmailSender,
  IdGenerator,
  LogSink,
  WebhookSender,
} from "@agent-meal/core";
import { StdoutJsonLogSink } from "@agent-meal/core";
import {
  GatewayClient,
  HttpWebhookSender,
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
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
  runPgMigrations,
  type PgPools,
} from "@agent-meal/adapters";
import {
  ProviderPool,
  SlidingWindowCircuitBreaker,
  createLlmGatewayApp,
  type GatewayProviderConfig,
  type LlmGatewayAppContext,
} from "@agent-meal/llm-gateway";
import {
  createRedisConversationRunStore,
  createServerApp,
  startHttpServer,
  type RateLimitConfig,
  type ServerAppContext,
} from "@agent-meal/server";
import { createWorkerAgent, type WorkerAgentRuntime } from "@agent-meal/worker-agent";
import { createWorkerAsync, type WorkerAsyncRuntime } from "@agent-meal/worker-async";
import {
  createWorkerReceipt,
  type WorkerReceiptRuntime,
} from "@agent-meal/worker-receipt";
import { createCronRunner, type CronRunner } from "@agent-meal/cron";
import { MockLlmServer } from "../../../test/helpers/mock-llm-server.js";

export const E2E_SECRETS_MASTER_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const E2E_INTERNAL_TOKEN = "e2e-dist-internal-token-2026";

export const E2E_S3_CONFIG = {
  endpoint: process.env.S3_ENDPOINT ?? "http://localhost:9000",
  publicEndpoint: process.env.S3_PUBLIC_ENDPOINT ?? "http://localhost:8080/s3",
  accessKeyId: process.env.S3_ACCESS_KEY ?? "agentmeal",
  secretAccessKey: process.env.S3_SECRET_KEY ?? "agentmeal_minio_dev",
  bucket: process.env.S3_BUCKET ?? "agentmeal-receipts",
};

export const E2E_KAFKA_BROKERS = (process.env.KAFKA_BROKERS ?? "localhost:9094")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const E2E_REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

export interface DistributedStackOptions {
  maxUserReceiptBytes?: number;
  maxConcurrentRunsPerUser?: number;
  defaultInitialCredits?: number;
  registrationEnabled?: boolean;
  emailVerificationRequired?: boolean;
  emailSender?: EmailSender;
  seedAdmin?: { username: string; password: string };
  sseKeepaliveMs?: number;
  authRateLimit?: Partial<RateLimitConfig>;
  reminderTestRateLimit?: Partial<RateLimitConfig>;
  compactionConfig?: Partial<CompactionConfig>;
  outboxPollIntervalMs?: number;
  providerTimeoutMs?: number;
  circuitBreaker?: {
    failureThreshold?: number;
    windowMs?: number;
    openDurationMs?: number;
    halfOpenSuccessThreshold?: number;
  };
  gatewayRateLimitConfig?: {
    requestsPerWindow?: number;
    tokensPerWindow?: number;
    windowMs?: number;
  };
  allowInsecureWebhookLocalForTest?: boolean;
  webhookSender?: WebhookSender;
}

export interface ApiReplicaHandle {
  name: "api-1" | "api-2";
  url: string;
  ctx: ServerAppContext;
  close: () => Promise<void>;
}

export interface DistributedStack {
  stackId: string;
  adminCredentials: { username: string; password: string };
  mockLlm: MockLlmServer;
  gatewayUrl: string;
  gatewayCtx: LlmGatewayAppContext;
  providerPool: ProviderPool;
  api1Url: string;
  api2Url: string;
  api1: ApiReplicaHandle;
  api2: ApiReplicaHandle;
  workerAgent: WorkerAgentRuntime;
  workerReceipt: WorkerReceiptRuntime;
  workerAsync: WorkerAsyncRuntime;
  pgPools: PgPools;
  txManager: PgTransactionManager;
  redis: ReturnType<typeof createRedisClient>;
  objectStorage: MinioObjectStorage;
  logs: string[];
  isApi1Alive: () => boolean;
  killApi1: () => Promise<void>;
  trackUserId: (userId: string) => void;
  trackObjectKey: (objectKey: string) => void;
  createCron: (opts?: {
    clock?: Clock;
    receiptJobStaleTimeoutMs?: number;
    receiptRetentionDays?: number | null;
    auditRetentionDays?: number | null;
  }) => CronRunner;
  cleanup: () => Promise<void>;
}

function createIdGenerator(): IdGenerator {
  return {
    nextId(prefix = "id") {
      return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    },
  };
}

async function startHonoHttpServer(
  app: unknown,
): Promise<{ url: string; closeAll: () => Promise<void> }> {
  const started = await startHttpServer(app as never, {
    hostname: "127.0.0.1",
    port: 0,
  });
  return {
    url: `http://127.0.0.1:${started.port}`,
    closeAll: async () => {
      started.close();
    },
  };
}

function createCapturingLogSink(service: string, logs: string[]): LogSink {
  return new StdoutJsonLogSink({
    defaultService: service,
    stream: {
      write(chunk: string, cb?: () => void) {
        logs.push(chunk);
        cb?.();
        return true;
      },
    },
  });
}

async function cleanupTestUsersInPg(pgPools: PgPools, userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  await pgPools.systemPool.query(
    `DELETE FROM outbox_events WHERE user_id = ANY($1::text[])`,
    [userIds],
  );
  await pgPools.systemPool.query(
    `DELETE FROM users WHERE id = ANY($1::text[])`,
    [userIds],
  );
}

async function cleanupLeftoverTestState(pgPools: PgPools): Promise<void> {
  const existing = await pgPools.systemPool.query<{ id: string }>(
    `SELECT id FROM users WHERE username LIKE 'e2e_dist_%'`,
  );
  const ids = existing.rows.map((r) => r.id);
  await cleanupTestUsersInPg(pgPools, ids);

  // Clean up any orphaned unpublished outbox rows left over from aborted test runs
  await pgPools.systemPool.query(
    `DELETE FROM outbox_events
     WHERE published_at IS NULL
       AND (user_id IS NULL OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = outbox_events.user_id))`,
  );
}

export async function startDistributedStack(
  options: DistributedStackOptions = {},
): Promise<DistributedStack> {
  const stackId = crypto.randomBytes(4).toString("hex");
  const logs: string[] = [];
  const trackedUserIds = new Set<string>();
  const trackedObjectKeys = new Set<string>();

  const mockLlm = new MockLlmServer();
  await mockLlm.start(0);

  const pgPools = createPgPools({ maxConnections: 5 });
  const txManager = new PgTransactionManager(pgPools);
  await pgPools.ping();
  await runPgMigrations(pgPools.systemPool);
  await cleanupLeftoverTestState(pgPools);

  const redis = createRedisClient({ url: E2E_REDIS_URL });
  const objectStorage = new MinioObjectStorage(E2E_S3_CONFIG);
  await objectStorage.ensureBucket();

  const adminKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `e2e-admin-${stackId}`,
  });
  await adminKafka.ensureTopics();
  await adminKafka.close();

  // 1. Start apps/llm-gateway HTTP server
  const gwPgPools = createPgPools({ maxConnections: 5 });
  const gwTx = new PgTransactionManager(gwPgPools);
  const gwRedis = createRedisClient({ url: E2E_REDIS_URL });
  const gwUsageLedger = new PgLlmUsageLedgerRepository(gwTx);
  const gwProviders: GatewayProviderConfig[] = [
    {
      id: "primary",
      priority: 0,
      enabled: true,
      api: "openai-completions",
      baseUrl: mockLlm.providerBaseUrl("primary"),
      apiKey: "sk-e2e-primary-secret-key",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      summarizeModel: "deepseek-chat",
      embeddingModel: "text-embedding-3-small",
      timeoutMs: options.providerTimeoutMs ?? 10_000,
    },
    {
      id: "backup",
      priority: 1,
      enabled: true,
      api: "openai-completions",
      baseUrl: mockLlm.providerBaseUrl("backup"),
      apiKey: "sk-e2e-backup-secret-key",
      chatModel: "gpt-4o-mini",
      visionModel: "gpt-4o-mini",
      summarizeModel: "gpt-4o-mini",
      embeddingModel: "text-embedding-3-small",
      timeoutMs: options.providerTimeoutMs ?? 10_000,
    },
  ];
  const providerPool = new ProviderPool({
    providers: gwProviders,
    circuitBreaker: new SlidingWindowCircuitBreaker(options.circuitBreaker),
    logSink: createCapturingLogSink("llm-gateway", logs),
  });
  const gatewayCtx = createLlmGatewayApp({
    internalToken: E2E_INTERNAL_TOKEN,
    providerPool,
    usageLedger: gwUsageLedger,
    requestRateLimiter: new RedisSlidingWindowRateLimiter(gwRedis, {
      keyPrefix: `e2e:${stackId}:gw:req:`,
    }),
    redis: gwRedis,
    rateLimitConfig: options.gatewayRateLimitConfig,
    checkPostgres: async () => {
      await gwPgPools.systemPool.query("SELECT 1");
      return true;
    },
    checkRedis: () => pingRedis(gwRedis),
    logSink: createCapturingLogSink("llm-gateway", logs),
  });
  const gwHttp = await startHonoHttpServer(gatewayCtx.app);

  // 2. Helper to spin up an independent stateless Core API replica
  const adminCredentials = options.seedAdmin ?? {
    username: `e2e_dist_admin_${stackId}`,
    password: "AdminPassword123!",
  };

  const createApiReplica = async (
    name: "api-1" | "api-2",
    seedAdmin?: { username: string; password: string },
  ): Promise<ApiReplicaHandle> => {
    const apiPgPools = createPgPools({ maxConnections: 5 });
    const apiTx = new PgTransactionManager(apiPgPools);
    const apiRedis = createRedisClient({ url: E2E_REDIS_URL });
    const apiPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
    const apiKafka = new KafkaEventBus({
      brokers: E2E_KAFKA_BROKERS,
      clientId: `e2e-${name}-${stackId}`,
    });
    const apiS3 = new MinioObjectStorage(E2E_S3_CONFIG);
    const apiCipher = new SecretEnvelopeCipher({
      masterKey: E2E_SECRETS_MASTER_KEY,
    });
    const apiGateway = new GatewayClient({
      gatewayUrl: gwHttp.url,
      internalToken: E2E_INTERNAL_TOKEN,
    });

    const ctx = createServerApp({
      trustProxy: true,
      sseKeepaliveMs: options.sseKeepaliveMs ?? 200,
      maxUserReceiptBytes: options.maxUserReceiptBytes,
      maxConcurrentRunsPerUser: options.maxConcurrentRunsPerUser,
      defaultInitialCredits: options.defaultInitialCredits,
      registrationEnabled: options.registrationEnabled,
      emailVerificationRequired: options.emailVerificationRequired ?? false,
      emailVerificationStore: new RedisEmailVerificationStore(apiRedis),
      emailSender: options.emailSender,
      seedAdmin,
      secretsMasterKey: E2E_SECRETS_MASTER_KEY,
      authRateLimit: options.authRateLimit,
      reminderTestRateLimit: options.reminderTestRateLimit,
      allowInsecureWebhookLocalForTest:
        options.allowInsecureWebhookLocalForTest,
      pgPools: apiPgPools,
      txManager: apiTx,
      controlRepo: new PgControlRepository(apiTx),
      creditRepo: new PgCreditRepository(apiTx),
      outboxRepo: new PgOutboxRepository(apiTx),
      receiptJobRepo: new PgReceiptJobRepository(apiTx),
      llmUsageRepo: new PgLlmUsageLedgerRepository(apiTx),
      tenantReposFactory: (userId) =>
        createPgTenantRepositories(apiTx, userId, {
          pubSub: apiPubSub,
          cipher: apiCipher,
        }),
      objectStorage: apiS3,
      eventBus: apiKafka,
      distributedLock: new RedisDistributedLock(apiRedis),
      rateLimiter: new RedisSlidingWindowRateLimiter(apiRedis),
      idempotencyStore: new RedisIdempotencyStore(apiRedis),
      sessionCache: new RedisSessionCache(apiRedis),
      pubSub: apiPubSub,
      conversationRunStore: createRedisConversationRunStore(apiRedis),
      gatewayClient: apiGateway,
      webhookSender: options.webhookSender,
      logSink: createCapturingLogSink(name, logs),
      checkPostgres: async () => {
        await apiPgPools.ping();
        return true;
      },
      checkRedis: () => pingRedis(apiRedis),
      checkKafka: () => apiKafka.checkHealth(),
      checkS3: () => apiS3.checkHealth(),
      onClose: async () => {
        await apiPubSub.close().catch(() => {});
        await apiRedis.quit().catch(() => {});
        await apiKafka.close().catch(() => {});
        await apiPgPools.close().catch(() => {});
      },
    });

    await ctx.ready;
    const httpHandle = await startHonoHttpServer(ctx.app);

    return {
      name,
      url: httpHandle.url,
      ctx,
      close: async () => {
        await httpHandle.closeAll();
        await ctx.close();
      },
    };
  };

  const api1 = await createApiReplica("api-1", adminCredentials);
  const api2 = await createApiReplica("api-2");
  const seededAdminRecord = await api1.ctx.controlRepo.findUserByUsername(
    adminCredentials.username,
  );
  if (seededAdminRecord) {
    trackedUserIds.add(seededAdminRecord.id);
  }
  let api1Alive = true;

  // 3. Start worker-agent, worker-receipt, worker-async
  const waPgPools = createPgPools({ maxConnections: 5 });
  const waRedis = createRedisClient({ url: E2E_REDIS_URL });
  const waPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
  const waKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `e2e-worker-agent-${stackId}`,
    fromBeginning: false,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 300,
  });
  const workerAgent = createWorkerAgent({
    pgPools: waPgPools,
    redis: waRedis,
    redisPubSub: waPubSub,
    kafkaBus: waKafka,
    gatewayClient: new GatewayClient({
      gatewayUrl: gwHttp.url,
      internalToken: E2E_INTERNAL_TOKEN,
    }),
    compactionConfig: options.compactionConfig,
    logSink: createCapturingLogSink("worker-agent", logs),
    groupId: `worker-agent-e2e-${stackId}`,
    ensureKafkaTopics: false,
  });

  const wrPgPools = createPgPools({ maxConnections: 5 });
  const wrRedis = createRedisClient({ url: E2E_REDIS_URL });
  const wrPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
  const wrKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `e2e-worker-receipt-${stackId}`,
    fromBeginning: false,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 300,
  });
  const workerReceipt = createWorkerReceipt({
    pgPools: wrPgPools,
    redis: wrRedis,
    redisPubSub: wrPubSub,
    kafkaBus: wrKafka,
    objectStorage: new MinioObjectStorage(E2E_S3_CONFIG),
    gatewayClient: new GatewayClient({
      gatewayUrl: gwHttp.url,
      internalToken: E2E_INTERNAL_TOKEN,
    }),
    maxUserReceiptBytes: options.maxUserReceiptBytes,
    logSink: createCapturingLogSink("worker-receipt", logs),
    groupId: `worker-receipt-e2e-${stackId}`,
    ensureKafkaTopics: false,
  });

  const wasPgPools = createPgPools({ maxConnections: 5 });
  const wasRedis = createRedisClient({ url: E2E_REDIS_URL });
  const wasPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
  const wasKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `e2e-worker-async-${stackId}`,
    fromBeginning: false,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 300,
  });
  const workerAsync = createWorkerAsync({
    pgPools: wasPgPools,
    redis: wasRedis,
    redisPubSub: wasPubSub,
    kafkaBus: wasKafka,
    gatewayClient: new GatewayClient({
      gatewayUrl: gwHttp.url,
      internalToken: E2E_INTERNAL_TOKEN,
    }),
    webhookSender:
      options.webhookSender ??
      new HttpWebhookSender({
        allowInsecureLocalForTest: options.allowInsecureWebhookLocalForTest,
      }),
    secretsMasterKey: E2E_SECRETS_MASTER_KEY,
    compactionConfig: options.compactionConfig,
    outboxPollIntervalMs: options.outboxPollIntervalMs ?? 200,
    logSink: createCapturingLogSink("worker-async", logs),
    groupId: `worker-async-e2e-${stackId}`,
    ensureKafkaTopics: false,
  });

  await Promise.all([
    workerAgent.start(),
    workerReceipt.start(),
    workerAsync.start(),
  ]);

  // Allow kafkajs newly-joined consumers (fromBeginning: false) to settle LIST_OFFSETS
  await new Promise((resolve) => setTimeout(resolve, 600));

  const activeCronRunners: CronRunner[] = [];

  return {
    stackId,
    adminCredentials,
    mockLlm,
    gatewayUrl: gwHttp.url,
    gatewayCtx,
    providerPool,
    api1Url: api1.url,
    api2Url: api2.url,
    api1,
    api2,
    workerAgent,
    workerReceipt,
    workerAsync,
    pgPools,
    txManager,
    redis,
    objectStorage,
    logs,
    isApi1Alive: () => api1Alive,
    killApi1: async () => {
      if (!api1Alive) return;
      api1Alive = false;
      await api1.close();
    },
    trackUserId: (userId: string) => {
      trackedUserIds.add(userId);
    },
    trackObjectKey: (objectKey: string) => {
      trackedObjectKeys.add(objectKey);
    },
    createCron: (cronOpts) => {
      const runner = createCronRunner({
        pgPools,
        redis,
        objectStorage,
        clock: cronOpts?.clock,
        receiptJobStaleTimeoutMs: cronOpts?.receiptJobStaleTimeoutMs,
        receiptRetentionDays: cronOpts?.receiptRetentionDays,
        auditRetentionDays: cronOpts?.auditRetentionDays,
        ids: createIdGenerator(),
        logSink: createCapturingLogSink("cron", logs),
      });
      activeCronRunners.push(runner);
      return runner;
    },
    cleanup: async () => {
      if (api1Alive) {
        api1Alive = false;
        await api1.close().catch(() => {});
      }
      await api2.close().catch(() => {});

      await Promise.allSettled([
        workerAgent.beginShutdown(2_000).then(() => workerAgent.close()),
        workerReceipt.beginShutdown(2_000).then(() => workerReceipt.close()),
        workerAsync.beginShutdown(2_000).then(() => workerAsync.close()),
      ]);
      await Promise.allSettled([
        waKafka.close(),
        waPubSub.close(),
        waRedis.quit(),
        waPgPools.close(),
        wrKafka.close(),
        wrPubSub.close(),
        wrRedis.quit(),
        wrPgPools.close(),
        wasKafka.close(),
        wasPubSub.close(),
        wasRedis.quit(),
        wasPgPools.close(),
      ]);

      await Promise.allSettled(activeCronRunners.map((r) => r.close()));
      await gwHttp.closeAll().catch(() => {});
      await gatewayCtx.beginShutdown(1_000).catch(() => {});
      await gwRedis.quit().catch(() => {});
      await gwPgPools.close().catch(() => {});
      await mockLlm.stop().catch(() => {});

      // Clean MinIO objects for tracked keys & tracked users
      for (const userId of trackedUserIds) {
        const prefixObjs = await objectStorage
          .listObjects(`receipts/${userId}/`)
          .catch(() => []);
        for (const obj of prefixObjs) {
          trackedObjectKeys.add(obj.objectKey);
        }
      }
      await Promise.allSettled(
        [...trackedObjectKeys].map((key) => objectStorage.deleteObject(key)),
      );

      // Clean PG rows created during test run
      await cleanupTestUsersInPg(pgPools, [...trackedUserIds]).catch(() => {});
      await cleanupLeftoverTestState(pgPools).catch(() => {});

      await redis.quit().catch(() => {});
      await pgPools.close().catch(() => {});
    },
  };
}

export function extractCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) {
    throw new Error(`Expected Set-Cookie header, status=${res.status}`);
  }
  return setCookie.split(";")[0]!;
}

export interface ParsedSseFrame {
  id?: string;
  event: string;
  data: unknown;
  rawData: string;
}

export class SseStreamReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";

  constructor(response: Response) {
    if (!response.body) {
      throw new Error("Response has no readable body for SSE");
    }
    this.reader = response.body.getReader();
  }

  async nextFrame(timeoutMs = 15_000): Promise<ParsedSseFrame | null> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = this.buffer.search(/\r?\n\r?\n/);
      if (idx >= 0) {
        const sepMatch = this.buffer.slice(idx).match(/^\r?\n\r?\n/);
        const sepLen = sepMatch ? sepMatch[0].length : 2;
        const block = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + sepLen);

        const parsed = parseSseBlock(block);
        if (parsed) return parsed;
        continue;
      }

      const remainingMs = Math.max(10, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readRes = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`SSE read timed out after ${timeoutMs}ms`)),
            remainingMs,
          );
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (readRes.done) {
        if (this.buffer.trim()) {
          const parsed = parseSseBlock(this.buffer);
          this.buffer = "";
          if (parsed) return parsed;
        }
        return null;
      }
      this.buffer += this.decoder.decode(readRes.value, { stream: true });
    }
  }

  async readAll(timeoutMs = 20_000): Promise<ParsedSseFrame[]> {
    const frames: ParsedSseFrame[] = [];
    while (true) {
      const frame = await this.nextFrame(timeoutMs);
      if (!frame) break;
      frames.push(frame);
      if (
        frame.event === "done" ||
        frame.event === "cancelled" ||
        frame.event === "error" ||
        frame.event === "job_completed" ||
        frame.event === "job_failed"
      ) {
        break;
      }
    }
    await this.close();
    return frames;
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}

function parseSseBlock(block: string): ParsedSseFrame | null {
  const lines = block.split(/\r?\n/);
  let id: string | undefined;
  let event = "message";
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("id:")) {
      id = line.slice(3).trim();
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim());
    }
  }

  if (dataLines.length === 0) return null;
  const rawData = dataLines.join("\n");
  let data: unknown = rawData;
  try {
    data = JSON.parse(rawData);
  } catch {
    // keep raw string
  }
  return { id, event, data, rawData };
}

export async function waitUntil(
  fn: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

export function createValidPngBytes(width = 128, height = 128): Uint8Array {
  // Minimal valid PNG signature + IHDR chunk (24+ bytes) passing magic bytes & dimension checks
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  buf[8] = 0;
  buf[9] = 0;
  buf[10] = 0;
  buf[11] = 13;
  // "IHDR"
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  // Width (big-endian uint32)
  buf[16] = (width >>> 24) & 0xff;
  buf[17] = (width >>> 16) & 0xff;
  buf[18] = (width >>> 8) & 0xff;
  buf[19] = width & 0xff;
  // Height (big-endian uint32)
  buf[20] = (height >>> 24) & 0xff;
  buf[21] = (height >>> 16) & 0xff;
  buf[22] = (height >>> 8) & 0xff;
  buf[23] = height & 0xff;
  buf[24] = 8; // bit depth
  buf[25] = 2; // color type RGB
  return buf;
}
