import crypto from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import {
  OutboxEventSchema,
  WorkingContextSchema,
  type OutboxEvent,
} from "@agent-meal/protocol";
import {
  AppError,
  ContextCompactor,
  DeterministicFallbackSummarizer,
  FallbackContextSummarizer,
  InventoryService,
  ReminderService,
  StdoutJsonLogSink,
  redact,
  redactString,
  runWithTraceContext,
  type Clock,
  type CompactionConfig,
  type ContextSummarizer,
  type EventBusSubscription,
  type IdGenerator,
  type LogSink,
  type WebhookSender,
} from "@agent-meal/core";
import {
  GatewayClient,
  GatewayContextSummarizer,
  HttpWebhookSender,
  KAFKA_TOPICS,
  KafkaEventBus,
  PgOutboxRepository,
  PgTransactionManager,
  RedisPubSub,
  SecretEnvelopeCipher,
  StoredWebhookGateway,
  WEBHOOK_SECRET_INVALIDATION_CHANNEL,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
  type PgPools,
} from "@agent-meal/adapters";

type RedisClient = ReturnType<typeof createRedisClient>;

const DEFAULT_OUTBOX_BATCH_SIZE = 20;
const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 1_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;
const DEFAULT_WEBHOOK_CACHE_TTL_MS = 300_000;
const MAX_CACHED_WEBHOOK_GATEWAYS = 1_000;

const CompactionPayloadSchema = z.object({
  conversationId: z.string().min(1),
  expectedPreviousCoveredUntilMessageId: z.string().min(1).nullable().optional(),
  workingContext: WorkingContextSchema.optional(),
  traceId: z.string().min(1).optional(),
});

const ReminderDuePayloadSchema = z.object({
  userId: z.string().min(1).optional(),
  traceId: z.string().min(1).optional(),
});

function createIdGenerator(): IdGenerator {
  return {
    nextId(prefix = "id") {
      return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface WorkerAsyncOptions {
  pgPools?: PgPools;
  redis?: RedisClient;
  redisPubSub?: RedisPubSub;
  kafkaBus?: KafkaEventBus;
  gatewayClient?: GatewayClient;
  summarizer?: ContextSummarizer;
  summarizerTimeoutMs?: number;
  compactionConfig?: Partial<CompactionConfig>;
  webhookSender?: WebhookSender;
  secretsMasterKey?: string | null;
  previousSecretsMasterKeys?: string | string[] | null;
  outboxBatchSize?: number;
  outboxPollIntervalMs?: number;
  clock?: Clock;
  ids?: IdGenerator;
  logSink?: LogSink;
  groupId?: string;
  ensureKafkaTopics?: boolean;
}

export interface WorkerAsyncRuntime {
  app: Hono;
  start: () => Promise<void>;
  relayOutboxBatch: () => Promise<number>;
  handleOutboxEvent: (event: OutboxEvent) => Promise<void>;
  beginShutdown: (graceMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

export function createWorkerAsync(
  options: WorkerAsyncOptions = {},
): WorkerAsyncRuntime {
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
      clientId: process.env.KAFKA_CLIENT_ID ?? "worker-async",
    });

  const gatewayClient =
    options.gatewayClient ??
    new GatewayClient({
      gatewayUrl: process.env.LLM_GATEWAY_URL ?? "http://localhost:4000",
      internalToken: process.env.LLM_GATEWAY_INTERNAL_TOKEN ?? "",
    });

  const secretCipher = new SecretEnvelopeCipher({
    masterKey: options.secretsMasterKey,
    previousMasterKeys: options.previousSecretsMasterKeys,
  });
  const webhookSender = options.webhookSender ?? new HttpWebhookSender();
  const outboxRepo = new PgOutboxRepository(txManager);

  const clock: Clock = options.clock ?? { now: () => new Date() };
  const ids = options.ids ?? createIdGenerator();
  const logSink =
    options.logSink ??
    new StdoutJsonLogSink({ defaultService: "worker-async" });

  const outboxBatchSize = Math.max(
    1,
    options.outboxBatchSize ?? DEFAULT_OUTBOX_BATCH_SIZE,
  );
  const outboxPollIntervalMs = Math.max(
    100,
    options.outboxPollIntervalMs ?? DEFAULT_OUTBOX_POLL_INTERVAL_MS,
  );
  const groupId = options.groupId ?? "worker-async";

  // Bounded cache of StoredWebhookGateway per tenant, invalidated via Redis Pub/Sub
  const webhookGateways = new Map<string, StoredWebhookGateway>();
  let unsubscribeWebhookInvalidation: (() => Promise<void>) | null = null;
  let subscription: EventBusSubscription | null = null;
  let relayTimer: ReturnType<typeof setTimeout> | null = null;
  let relayInFlight: Promise<number> | null = null;
  let shuttingDown = false;
  let closed = false;
  const inFlightPromises = new Set<Promise<void>>();
  const idleWaiters: Array<() => void> = [];

  const notifyIdle = () => {
    if (inFlightPromises.size === 0 && !relayInFlight && idleWaiters.length > 0) {
      while (idleWaiters.length > 0) {
        idleWaiters.shift()?.();
      }
    }
  };

  const getWebhookGateway = (userId: string): StoredWebhookGateway => {
    const existing = webhookGateways.get(userId);
    if (existing) {
      // Refresh LRU insertion order
      webhookGateways.delete(userId);
      webhookGateways.set(userId, existing);
      return existing;
    }
    const repos = createPgTenantRepositories(txManager, userId, {
      pubSub,
      cipher: secretCipher,
    });
    const gateway = new StoredWebhookGateway(repos.webhookSecrets, webhookSender, {
      cacheTtlMs: DEFAULT_WEBHOOK_CACHE_TTL_MS,
      userId,
    });
    if (webhookGateways.size >= MAX_CACHED_WEBHOOK_GATEWAYS) {
      const oldestKey = webhookGateways.keys().next().value;
      if (oldestKey) {
        webhookGateways.delete(oldestKey);
      }
    }
    webhookGateways.set(userId, gateway);
    return gateway;
  };

  const checkPostgres = async (): Promise<boolean> => {
    try {
      await pgPools.ping();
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
      service: "worker-async",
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
            gateway: "draining",
          },
        },
        503,
      );
    }

    const [pgOk, redisOk, kafkaOk, gatewayOk] = await Promise.all([
      checkPostgres(),
      pingRedis(redis),
      kafkaBus.checkHealth().catch(() => false),
      checkGateway(),
    ]);

    const ok = pgOk && redisOk && kafkaOk && gatewayOk;
    return c.json(
      {
        ok,
        status: ok ? "ready" : "not_ready",
        checks: {
          postgres: pgOk ? "ok" : "error",
          redis: redisOk ? "ok" : "error",
          kafka: kafkaOk ? "ok" : "error",
          gateway: gatewayOk ? "ok" : "error",
        },
      },
      ok ? 200 : 503,
    );
  });

  const relayOutboxBatch = async (): Promise<number> => {
    const batch = await outboxRepo.claimPendingBatch(
      outboxBatchSize,
      clock.now().toISOString(),
    );
    for (const event of batch) {
      if (shuttingDown) break;
      try {
        await kafkaBus.publish(
          KAFKA_TOPICS.OUTBOX_EVENTS,
          event.userId ?? event.aggregateId,
          event,
          {
            "x-event-type": event.eventType,
            ...(event.userId ? { "x-user-id": event.userId } : {}),
          },
        );
        await outboxRepo.markPublished(event.id, clock.now().toISOString());
      } catch (err) {
        const delayMs = Math.min(
          300_000,
          1_000 * 2 ** Math.min(event.retryCount, 8),
        );
        const nextRetryAt = new Date(
          clock.now().getTime() + delayMs,
        ).toISOString();
        const safeErr = redactString(
          err instanceof Error ? err.message : String(err),
        ).slice(0, 500);
        await outboxRepo.markRetryOrFailed(event.id, safeErr, nextRetryAt);
        await logSink.write({
          level: "warn",
          code: "OUTBOX_RELAY_PUBLISH_FAILED",
          outboxId: event.id,
          eventType: event.eventType,
          retryCount: event.retryCount + 1,
          nextRetryAt,
          error: safeErr,
        });
      }
    }
    return batch.length;
  };

  const scheduleNextRelay = (delayMs: number): void => {
    if (shuttingDown || closed) return;
    relayTimer = setTimeout(() => {
      relayTimer = null;
      if (shuttingDown || closed) return;
      const run = relayOutboxBatch()
        .then((count) => {
          scheduleNextRelay(
            count >= outboxBatchSize ? 10 : outboxPollIntervalMs,
          );
          return count;
        })
        .catch((err) => {
          void logSink.write({
            level: "error",
            code: "OUTBOX_RELAY_LOOP_ERROR",
            error: redact(err),
          });
          scheduleNextRelay(outboxPollIntervalMs);
          return 0;
        })
        .finally(() => {
          if (relayInFlight === run) {
            relayInFlight = null;
            notifyIdle();
          }
        });
      relayInFlight = run;
    }, Math.max(0, delayMs));
    relayTimer.unref?.();
  };

  const handleOutboxEvent = async (rawEvent: OutboxEvent): Promise<void> => {
    const event = OutboxEventSchema.parse(rawEvent);
    const payloadTraceId =
      typeof event.payload.traceId === "string"
        ? event.payload.traceId
        : undefined;
    const traceId = payloadTraceId || ids.nextId("trc");

    await runWithTraceContext(
      {
        traceId,
        requestId: event.id,
        userId: event.userId ?? undefined,
        service: "worker-async",
      },
      async () => {
        if (event.eventType === "context.compaction_requested") {
          const parsed = CompactionPayloadSchema.parse(event.payload);
          const userId = event.userId;
          if (!userId) {
            await logSink.write({
              level: "warn",
              code: "OUTBOX_COMPACTION_MISSING_USER",
              outboxId: event.id,
              conversationId: parsed.conversationId,
            });
            return;
          }

          const repos = createPgTenantRepositories(txManager, userId);
          const workingContext =
            parsed.workingContext ??
            (await repos.conversations.getWorkingContext(parsed.conversationId));
          if (!workingContext) {
            await logSink.write({
              level: "info",
              code: "OUTBOX_COMPACTION_NO_WORKING_CONTEXT",
              outboxId: event.id,
              conversationId: parsed.conversationId,
            });
            return;
          }

          const primarySummarizer =
            options.summarizer ??
            new GatewayContextSummarizer(gatewayClient, {
              getMetadata: () => ({
                traceId,
                correlationId: event.id,
                userId,
              }),
              timeoutMs: options.summarizerTimeoutMs,
            });
          const summarizer = new FallbackContextSummarizer(
            primarySummarizer,
            new DeterministicFallbackSummarizer(),
          );
          const compactor = new ContextCompactor(
            repos.conversations,
            repos.audit,
            summarizer,
            clock,
            ids,
            options.compactionConfig,
          );

          const res = await compactor.maybeCompact({
            conversationId: parsed.conversationId,
            workingContext,
            expectedPreviousCoveredUntilMessageId:
              parsed.expectedPreviousCoveredUntilMessageId,
          });

          if (!res.compacted) {
            await logSink.write({
              level: "info",
              code: "OUTBOX_COMPACTION_SKIPPED",
              outboxId: event.id,
              conversationId: parsed.conversationId,
              coveredUntilMessageId: res.summary?.coveredUntilMessageId ?? null,
            });
          } else {
            await logSink.write({
              level: "info",
              code: "OUTBOX_COMPACTION_COMPLETED",
              outboxId: event.id,
              conversationId: parsed.conversationId,
              summaryId: res.summary?.id ?? null,
            });
          }
          return;
        }

        if (event.eventType === "reminder.expiring_due") {
          const parsed = ReminderDuePayloadSchema.parse(event.payload);
          const userId = event.userId ?? parsed.userId;
          if (!userId) {
            await logSink.write({
              level: "warn",
              code: "OUTBOX_REMINDER_MISSING_USER",
              outboxId: event.id,
            });
            return;
          }

          const repos = createPgTenantRepositories(txManager, userId, {
            pubSub,
            cipher: secretCipher,
          });
          const inventoryService = new InventoryService(
            repos.inventory,
            repos.audit,
            clock,
            ids,
            repos.tx,
          );
          const webhookGateway = getWebhookGateway(userId);
          const reminderService = new ReminderService(
            repos.reminderSettings,
            webhookGateway,
            inventoryService,
            repos.audit,
            clock,
            ids,
            repos.tx,
          );

          const res = await reminderService.runScheduledCheck();
          await logSink.write({
            level: "info",
            code: "OUTBOX_REMINDER_PROCESSED",
            outboxId: event.id,
            action: res.action,
            expiringCount: res.expiringCount,
          });
          return;
        }

        await logSink.write({
          level: "warn",
          code: "OUTBOX_UNKNOWN_EVENT_TYPE",
          outboxId: event.id,
          eventType: event.eventType,
        });
      },
    );
  };

  const start = async (): Promise<void> => {
    if (options.ensureKafkaTopics !== false) {
      await kafkaBus.ensureTopics();
    }

    unsubscribeWebhookInvalidation = await pubSub.subscribe(
      WEBHOOK_SECRET_INVALIDATION_CHANNEL,
      (message) => {
        try {
          const parsed = JSON.parse(message) as { userId?: string };
          if (parsed.userId) {
            webhookGateways.get(parsed.userId)?.invalidate();
          } else {
            for (const gw of webhookGateways.values()) {
              gw.invalidate();
            }
          }
        } catch {
          for (const gw of webhookGateways.values()) {
            gw.invalidate();
          }
        }
      },
    );

    subscription = await kafkaBus.subscribe<OutboxEvent>({
      topic: KAFKA_TOPICS.OUTBOX_EVENTS,
      groupId,
      dlqTopic: KAFKA_TOPICS.OUTBOX_EVENTS_DLQ,
      maxRetries: 3,
      handler: async (msg) => {
        if (shuttingDown) {
          throw new AppError({
            code: "SERVICE_UNAVAILABLE",
            message: "worker-async 正在优雅停机。",
            statusCode: 503,
            retryable: true,
          });
        }
        const task = handleOutboxEvent(msg.value);
        inFlightPromises.add(task);
        try {
          await task;
        } finally {
          inFlightPromises.delete(task);
          notifyIdle();
        }
      },
    });

    scheduleNextRelay(0);
  };

  const beginShutdown = async (
    graceMs: number = DEFAULT_SHUTDOWN_GRACE_MS,
  ): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    if (relayTimer) {
      clearTimeout(relayTimer);
      relayTimer = null;
    }

    if (subscription) {
      const sub = subscription;
      subscription = null;
      await sub.stop().catch(() => {});
    }

    if (inFlightPromises.size > 0 || relayInFlight) {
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

      const pending: Array<Promise<unknown>> = [...inFlightPromises];
      if (relayInFlight) pending.push(relayInFlight);
      if (pending.length > 0) {
        await Promise.race([Promise.allSettled(pending), sleep(2_000)]);
      }
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await beginShutdown();
    if (unsubscribeWebhookInvalidation) {
      const unsub = unsubscribeWebhookInvalidation;
      unsubscribeWebhookInvalidation = null;
      await unsub().catch(() => {});
    }
    webhookGateways.clear();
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
    relayOutboxBatch,
    handleOutboxEvent,
    beginShutdown,
    close,
  };
}
