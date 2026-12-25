import crypto from "node:crypto";
import { Hono } from "hono";
import {
  ReceiptJobPayloadSchema,
  type ReceiptJobPayload,
  type ReceiptJobProgressEvent,
} from "@agent-meal/protocol";
import {
  AppError,
  CreditService,
  IntakeService,
  InventoryService,
  ShoppingListService,
  StdoutJsonLogSink,
  VISION_ESTIMATED_FREEZE_CREDITS,
  createDefaultReceiptPipeline,
  redact,
  redactString,
  runWithTraceContext,
  type Clock,
  type EventBusSubscription,
  type IdGenerator,
  type LogSink,
  type ObjectStorage,
  type ReceiptPipelineRunner,
  type VisionIntakeProvider,
} from "@agent-meal/core";
import {
  GatewayClient,
  GatewayVisionIntakeProvider,
  KAFKA_TOPICS,
  KafkaEventBus,
  MinioObjectStorage,
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgTransactionManager,
  RedisPubSub,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
  type MinioObjectStorageOptions,
  type PgPools,
} from "@agent-meal/adapters";

type RedisClient = ReturnType<typeof createRedisClient>;

const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;

export function buildReceiptJobChannel(jobId: string): string {
  return `receipt:job:${jobId}`;
}

function createIdGenerator(): IdGenerator {
  return {
    nextId(prefix = "id") {
      return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
    },
  };
}

function parsePositiveIntEnv(raw?: string): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface WorkerReceiptOptions {
  pgPools?: PgPools;
  redis?: RedisClient;
  redisPubSub?: RedisPubSub;
  kafkaBus?: KafkaEventBus;
  objectStorage?: ObjectStorage & { checkHealth?: () => Promise<boolean> };
  objectStorageOptions?: MinioObjectStorageOptions;
  gatewayClient?: GatewayClient;
  visionProvider?: VisionIntakeProvider;
  pipelineRunner?: ReceiptPipelineRunner;
  visionTimeoutMs?: number;
  maxUserReceiptBytes?: number;
  clock?: Clock;
  ids?: IdGenerator;
  logSink?: LogSink;
  groupId?: string;
  ensureKafkaTopics?: boolean;
}

export interface WorkerReceiptRuntime {
  app: Hono;
  start: () => Promise<void>;
  processJob: (payload: ReceiptJobPayload) => Promise<void>;
  beginShutdown: (graceMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

export function createWorkerReceipt(
  options: WorkerReceiptOptions = {},
): WorkerReceiptRuntime {
  const ownsPgPools = !options.pgPools;
  const ownsRedis = !options.redis;
  const ownsPubSub = !options.redisPubSub;
  const ownsKafkaBus = !options.kafkaBus;

  const pgPools = options.pgPools ?? createPgPools();
  const txManager = new PgTransactionManager(pgPools);
  const redis = options.redis ?? createRedisClient();
  const pubSub = options.redisPubSub ?? new RedisPubSub();
  const kafkaBus =
    options.kafkaBus ??
    new KafkaEventBus({
      clientId: process.env.KAFKA_CLIENT_ID ?? "worker-receipt",
    });

  const objectStorage =
    options.objectStorage ??
    new MinioObjectStorage(options.objectStorageOptions);

  const gatewayClient =
    options.gatewayClient ??
    new GatewayClient({
      gatewayUrl: process.env.LLM_GATEWAY_URL ?? "http://localhost:4000",
      internalToken: process.env.LLM_GATEWAY_INTERNAL_TOKEN ?? "",
    });

  const clock: Clock = options.clock ?? { now: () => new Date() };
  const ids = options.ids ?? createIdGenerator();
  const logSink =
    options.logSink ??
    new StdoutJsonLogSink({ defaultService: "worker-receipt" });

  const controlRepo = new PgControlRepository(txManager);
  const creditRepo = new PgCreditRepository(txManager);
  const usageLedgerRepo = new PgLlmUsageLedgerRepository(txManager);
  const creditService = new CreditService(
    creditRepo,
    controlRepo,
    clock,
    ids,
    txManager,
  );

  const maxUserReceiptBytes =
    options.maxUserReceiptBytes ??
    parsePositiveIntEnv(process.env.AGENTMEAL_MAX_USER_RECEIPT_BYTES);

  const groupId = options.groupId ?? "worker-receipt";
  let subscription: EventBusSubscription | null = null;
  let shuttingDown = false;
  let closed = false;
  const inFlightPromises = new Set<Promise<void>>();
  const idleWaiters: Array<() => void> = [];

  const notifyIdle = () => {
    if (inFlightPromises.size === 0 && idleWaiters.length > 0) {
      while (idleWaiters.length > 0) {
        idleWaiters.shift()?.();
      }
    }
  };

  const checkPostgres = async (): Promise<boolean> => {
    try {
      await pgPools.ping();
      return true;
    } catch {
      return false;
    }
  };

  const checkObjectStorage = async (): Promise<boolean> => {
    if (typeof objectStorage.checkHealth === "function") {
      return objectStorage.checkHealth().catch(() => false);
    }
    try {
      await objectStorage.listObjects("receipts/__healthcheck__");
      return true;
    } catch {
      return false;
    }
  };

  const checkGateway = async (): Promise<boolean> => {
    const res = await gatewayClient.checkReady().catch(() => ({ ok: false }));
    return res.ok;
  };

  const app = new Hono();

  app.get("/healthz", (c) => {
    return c.json({
      ok: true,
      status: "healthy",
      service: "worker-receipt",
    });
  });

  app.get("/readyz", async (c) => {
    if (shuttingDown || closed) {
      return c.json(
        {
          ok: false,
          status: "draining",
          checks: {
            postgres: "draining",
            redis: "draining",
            kafka: "draining",
            s3: "draining",
            gateway: "draining",
          },
        },
        503,
      );
    }

    const [pgOk, redisOk, kafkaOk, s3Ok, gatewayOk] = await Promise.all([
      checkPostgres(),
      pingRedis(redis),
      kafkaBus.checkHealth().catch(() => false),
      checkObjectStorage(),
      checkGateway(),
    ]);

    const ok = pgOk && redisOk && kafkaOk && s3Ok && gatewayOk;
    return c.json(
      {
        ok,
        status: ok ? "ready" : "not_ready",
        checks: {
          postgres: pgOk ? "ok" : "error",
          redis: redisOk ? "ok" : "error",
          kafka: kafkaOk ? "ok" : "error",
          s3: s3Ok ? "ok" : "error",
          gateway: gatewayOk ? "ok" : "error",
        },
      },
      ok ? 200 : 503,
    );
  });

  const processJob = async (rawPayload: ReceiptJobPayload): Promise<void> => {
    const payload = ReceiptJobPayloadSchema.parse(rawPayload);

    await runWithTraceContext(
      {
        traceId: payload.traceId,
        requestId: payload.requestId,
        userId: payload.userId,
        service: "worker-receipt",
      },
      async () => {
        const channel = buildReceiptJobChannel(payload.jobId);
        const publishEvent = async (
          event: ReceiptJobProgressEvent,
        ): Promise<void> => {
          await pubSub.publish(channel, JSON.stringify(event));
        };

        const repos = createPgTenantRepositories(txManager, payload.userId);
        const claimed = await repos.receiptJobs.claimForProcessing(
          payload.jobId,
          clock.now().toISOString(),
        );

        if (!claimed) {
          await logSink.write({
            level: "info",
            code: "RECEIPT_JOB_ALREADY_CLAIMED",
            message: "小票任务已被抢占或已结束，幂等跳过",
            jobId: payload.jobId,
          });
          return;
        }

        await publishEvent({
          type: "job_status",
          jobId: payload.jobId,
          status: "processing",
          stage: null,
          operator: null,
        }).catch(() => {});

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

        const visionProvider =
          options.visionProvider ??
          new GatewayVisionIntakeProvider(gatewayClient, {
            getMetadata: () => ({
              traceId: payload.traceId,
              correlationId: payload.jobId,
              userId: payload.userId,
            }),
            visionTimeoutMs: options.visionTimeoutMs,
          });

        const pipelineRunner =
          options.pipelineRunner ?? createDefaultReceiptPipeline();

        const intakeService = new IntakeService(
          repos.drafts,
          repos.inventory,
          repos.audit,
          repos.tx,
          objectStorage,
          visionProvider,
          clock,
          ids,
          shoppingListService,
          {
            maxUserReceiptBytes,
            profileRepo: repos.profile,
            pipelineRunner,
          },
        );

        try {
          const draft = await intakeService.createDraftFromObjectKeys({
            objectKeys: payload.objectKeys,
            sourceType: payload.sourceType,
            jobId: payload.jobId,
            onProgress: async (event) => {
              if (event.type === "operator_progress") {
                await repos.receiptJobs
                  .updateProgress(
                    payload.jobId,
                    event.stage,
                    event.operator,
                    clock.now().toISOString(),
                  )
                  .catch(() => {});
              }
              await publishEvent(event).catch(() => {});
            },
          });

          await repos.receiptJobs.markSucceeded(
            payload.jobId,
            draft.id,
            clock.now().toISOString(),
          );

          const cacheHit = draft.cacheHit === true;
          if (cacheHit) {
            await creditService.refundOnFailureOrCacheHit({
              userId: payload.userId,
              frozenCredits: VISION_ESTIMATED_FREEZE_CREDITS,
              referenceType: "receipt_job",
              referenceId: payload.jobId,
              reason: "小票命中缓存复用，退还预冻结额度",
            });
          } else {
            const actualCredits =
              await usageLedgerRepo.sumCreditsByCorrelationId(payload.jobId);
            await creditService.settleFromUsage({
              userId: payload.userId,
              frozenCredits: VISION_ESTIMATED_FREEZE_CREDITS,
              actualCredits,
              referenceType: "receipt_job",
              referenceId: payload.jobId,
              reason: "小票识别完成按实际用量结算额度",
            });
          }

          await publishEvent({
            type: "job_completed",
            jobId: payload.jobId,
            draftId: draft.id,
            cacheHit,
          });
        } catch (err) {
          const appErr =
            err instanceof AppError
              ? err
              : new AppError({
                  code: "VLM_EXTRACTION_FAILED",
                  message:
                    err instanceof Error
                      ? redactString(err.message)
                      : "小票识别任务失败，请重试或转为手动录入。",
                  statusCode: 502,
                  retryable: true,
                });

          await logSink.write({
            level: "warn",
            code: "RECEIPT_JOB_FAILED",
            jobId: payload.jobId,
            errorCode: appErr.code,
            error: redact(err),
          });

          await repos.receiptJobs.markFailed(
            payload.jobId,
            appErr.code,
            appErr.message,
            clock.now().toISOString(),
          );

          await creditService.refundOnFailureOrCacheHit({
            userId: payload.userId,
            frozenCredits: VISION_ESTIMATED_FREEZE_CREDITS,
            referenceType: "receipt_job",
            referenceId: payload.jobId,
            reason: "小票识别失败，退还预冻结额度",
          });

          await publishEvent({
            type: "job_failed",
            jobId: payload.jobId,
            code: appErr.code,
            message: appErr.message,
            retryable: appErr.retryable,
          }).catch(() => {});
        }
      },
    );
  };

  const start = async (): Promise<void> => {
    if (options.ensureKafkaTopics !== false) {
      await kafkaBus.ensureTopics();
    }
    subscription = await kafkaBus.subscribe<ReceiptJobPayload>({
      topic: KAFKA_TOPICS.RECEIPT_JOBS,
      groupId,
      dlqTopic: KAFKA_TOPICS.RECEIPT_JOBS_DLQ,
      maxRetries: 3,
      handler: async (msg) => {
        if (shuttingDown) {
          throw new AppError({
            code: "SERVICE_UNAVAILABLE",
            message: "worker-receipt 正在优雅停机。",
            statusCode: 503,
            retryable: true,
          });
        }
        const task = processJob(msg.value);
        inFlightPromises.add(task);
        try {
          await task;
        } finally {
          inFlightPromises.delete(task);
          notifyIdle();
        }
      },
    });
  };

  const beginShutdown = async (
    graceMs: number = DEFAULT_SHUTDOWN_GRACE_MS,
  ): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    if (subscription) {
      const sub = subscription;
      subscription = null;
      await sub.stop().catch(() => {});
    }

    if (inFlightPromises.size > 0) {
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
        idleWaiters.push(finish);
      });

      if (inFlightPromises.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlightPromises]),
          sleep(2_000),
        ]);
      }
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await beginShutdown();
    if (ownsKafkaBus) {
      await kafkaBus.close().catch(() => {});
    }
    if (ownsPubSub) {
      await pubSub.close().catch(() => {});
    }
    if (ownsRedis) {
      await redis.quit().catch(() => {});
    }
    if (ownsPgPools) {
      await pgPools.close().catch(() => {});
    }
  };

  return {
    app,
    start,
    processJob,
    beginShutdown,
    close,
  };
}
