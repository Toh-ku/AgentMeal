import { Hono } from "hono";
import {
  ConversationCancelSignalSchema,
  ConversationCommandEventSchema,
  type AgentSseEvent,
  type ConversationCommandEvent,
  type SequencedConversationEvent,
} from "@agent-meal/protocol";
import {
  AgentService,
  AppError,
  CHAT_ESTIMATED_FREEZE_CREDITS,
  ConversationService,
  CreditService,
  InventoryService,
  MealLogService,
  PendingActionService,
  ProfileService,
  ShoppingListService,
  StdoutJsonLogSink,
  createCryptoIdGenerator,
  redact,
  redactString,
  runWithTraceContext,
  sleep,
  type Clock,
  type CompactionConfig,
  type EventBusSubscription,
  type IdGenerator,
  type LogSink,
} from "@agent-meal/core";
import {
  GatewayClient,
  KAFKA_TOPICS,
  KafkaEventBus,
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgOutboxRepository,
  PgTransactionManager,
  PiAgentRuntime,
  RedisDistributedLock,
  RedisPubSub,
  createGatewayStreamFn,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
  type PgPools,
  type PiAgentRuntimeOptions,
} from "@agent-meal/adapters";

type RedisClient = ReturnType<typeof createRedisClient>;

const LOCK_TTL_MS = 30_000;
const LOCK_RENEW_INTERVAL_MS = 10_000;
const ACTIVE_RUN_TTL_SECONDS = 120;
const TERMINAL_RUN_TTL_SECONDS = 30;
const RUN_EVENTS_TTL_SECONDS = 600;
const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;

export interface ActiveRunStateRecord {
  runId: string;
  userId: string;
  conversationId: string;
  status: "running" | "done" | "cancelled" | "error";
  lastSeq: number;
  startedAt: string;
  updatedAt: string;
}

export function buildConvLockKey(userId: string, conversationId: string): string {
  return `conv-lock:${userId}:${conversationId}`;
}

export function buildConvActiveKey(userId: string, conversationId: string): string {
  return `conv:active:${userId}:${conversationId}`;
}

export function buildUserActiveRunsKey(userId: string): string {
  return `user:active_runs:${userId}`;
}

export function buildRunCancelKey(runId: string): string {
  return `run:cancel:${runId}`;
}

export function buildConvCancelChannel(conversationId: string): string {
  return `conv:cancel:${conversationId}`;
}

export function buildConvEventsChannel(runId: string): string {
  return `conv:events:${runId}`;
}

export interface WorkerAgentOptions {
  pgPools?: PgPools;
  redis?: RedisClient;
  redisPubSub?: RedisPubSub;
  kafkaBus?: KafkaEventBus;
  gatewayClient?: GatewayClient;
  streamFnFactory?: (
    cmd: ConversationCommandEvent,
  ) => PiAgentRuntimeOptions["streamFn"];
  chatTimeoutMs?: number;
  compactionConfig?: Partial<CompactionConfig>;
  clock?: Clock;
  ids?: IdGenerator;
  logSink?: LogSink;
  groupId?: string;
  ensureKafkaTopics?: boolean;
}

export interface WorkerAgentRuntime {
  app: Hono;
  start: () => Promise<void>;
  processCommand: (cmd: ConversationCommandEvent) => Promise<void>;
  beginShutdown: (graceMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

export function createWorkerAgent(
  options: WorkerAgentOptions = {},
): WorkerAgentRuntime {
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
      clientId: process.env.KAFKA_CLIENT_ID ?? "worker-agent",
    });

  const gatewayClient =
    options.gatewayClient ??
    new GatewayClient({
      gatewayUrl: process.env.LLM_GATEWAY_URL ?? "http://localhost:4000",
      internalToken: process.env.LLM_GATEWAY_INTERNAL_TOKEN ?? "",
    });

  const clock: Clock = options.clock ?? { now: () => new Date() };
  const ids = options.ids ?? createCryptoIdGenerator();
  const logSink =
    options.logSink ?? new StdoutJsonLogSink({ defaultService: "worker-agent" });

  const lock = new RedisDistributedLock(redis);
  const controlRepo = new PgControlRepository(txManager);
  const creditRepo = new PgCreditRepository(txManager);
  const outboxRepo = new PgOutboxRepository(txManager);
  const usageLedgerRepo = new PgLlmUsageLedgerRepository(txManager);
  const creditService = new CreditService(
    creditRepo,
    controlRepo,
    clock,
    ids,
    txManager,
  );

  const groupId = options.groupId ?? "worker-agent";
  let subscription: EventBusSubscription | null = null;
  let shuttingDown = false;
  let closed = false;
  const inFlightControllers = new Map<string, AbortController>();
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

  const checkGateway = async (): Promise<boolean> => {
    const res = await gatewayClient.checkReady().catch(() => ({ ok: false }));
    return res.ok;
  };

  const app = new Hono();

  app.get("/healthz", (c) => {
    return c.json({
      ok: true,
      status: "healthy",
      service: "worker-agent",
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

  const processCommand = async (rawCmd: ConversationCommandEvent): Promise<void> => {
    const cmd = ConversationCommandEventSchema.parse(rawCmd);

    await runWithTraceContext(
      {
        traceId: cmd.traceId,
        requestId: cmd.requestId,
        userId: cmd.userId,
        service: "worker-agent",
      },
      async () => {
        const lockKey = buildConvLockKey(cmd.userId, cmd.conversationId);
        const activeKey = buildConvActiveKey(cmd.userId, cmd.conversationId);
        const userActiveRunsKey = buildUserActiveRunsKey(cmd.userId);
        const cancelKey = buildRunCancelKey(cmd.runId);
        const cancelChannel = buildConvCancelChannel(cmd.conversationId);
        const eventsChannel = buildConvEventsChannel(cmd.runId);

        let lockHandle = await lock.acquire(lockKey, LOCK_TTL_MS);
        for (let attempt = 0; !lockHandle && attempt < 5; attempt += 1) {
          if (shuttingDown) break;
          await sleep(400);
          lockHandle = await lock.acquire(lockKey, LOCK_TTL_MS);
        }

        if (!lockHandle) {
          await logSink.write({
            level: "warn",
            code: "WORKER_AGENT_LOCK_BUSY",
            message: "未能获取会话分布式锁，交由 Kafka 重试或跳过重复消费",
            conversationId: cmd.conversationId,
            runId: cmd.runId,
          });
          throw new AppError({
            code: "CONVERSATION_BUSY",
            message: "会话分布式锁正在被占用。",
            statusCode: 409,
            retryable: true,
          });
        }

        const abortController = new AbortController();
        inFlightControllers.set(cmd.runId, abortController);

        let renewTimer: ReturnType<typeof setInterval> | undefined;
        let unsubscribeCancel: (() => Promise<void>) | null = null;
        let lastSeq = 0;
        let publishChain: Promise<void> = Promise.resolve();
        let kafkaPublishChain: Promise<void> = Promise.resolve();
        let terminalStatus: "done" | "error" | "cancelled" = "done";
        let pendingTerminalEvent: AgentSseEvent | null = null;

        const isTerminalAgentEvent = (event: AgentSseEvent): boolean =>
          event.type === "done" ||
          event.type === "cancelled" ||
          event.type === "error";

        const writeActiveState = async (
          status: ActiveRunStateRecord["status"],
          seq: number,
          ttlSeconds: number,
        ): Promise<void> => {
          const state: ActiveRunStateRecord = {
            runId: cmd.runId,
            userId: cmd.userId,
            conversationId: cmd.conversationId,
            status,
            lastSeq: seq,
            startedAt: cmd.createdAt,
            updatedAt: clock.now().toISOString(),
          };
          await redis.set(activeKey, JSON.stringify(state), "EX", ttlSeconds);
        };

        const enqueueSequencedEvent = (event: AgentSseEvent): void => {
          // 终态事件（done / cancelled / error）延后至额度结算、activeKey 置为终态且释放锁之后再推送，
          // 防止客户端收到 done 后立刻发起下一轮请求时与 worker 收尾写 Redis 撞锁导致 409 CONVERSATION_BUSY。
          if (isTerminalAgentEvent(event)) {
            pendingTerminalEvent = event;
            return;
          }

          const seq = ++lastSeq;
          const timestamp = clock.now().toISOString();
          const sequenced: SequencedConversationEvent = {
            runId: cmd.runId,
            traceId: cmd.traceId,
            userId: cmd.userId,
            conversationId: cmd.conversationId,
            seq,
            event,
            timestamp,
          };
          const json = JSON.stringify(sequenced);

          const activeStateJson = JSON.stringify({
            runId: cmd.runId,
            userId: cmd.userId,
            conversationId: cmd.conversationId,
            status: "running",
            lastSeq: seq,
            startedAt: cmd.createdAt,
            updatedAt: timestamp,
          } satisfies ActiveRunStateRecord);

          // Single Redis pipeline RTT (RPUSH + EXPIRE + PUBLISH + SET activeKey) for live SSE delivery;
          // Kafka conversation.events runs on an independent ordered queue so live tokens never stall on broker acks.
          publishChain = publishChain
            .then(async () => {
              await pubSub.appendAndPublishRunEvent({
                runId: cmd.runId,
                channel: eventsChannel,
                payload: json,
                ttlSeconds: RUN_EVENTS_TTL_SECONDS,
                activeKey,
                activeValue: activeStateJson,
                activeTtlSeconds: ACTIVE_RUN_TTL_SECONDS,
              });
            })
            .catch((err) => {
              void logSink.write({
                level: "error",
                code: "WORKER_AGENT_EVENT_PUBLISH_ERROR",
                runId: cmd.runId,
                conversationId: cmd.conversationId,
                seq,
                error: redact(err),
              });
            });

          kafkaPublishChain = kafkaPublishChain
            .then(async () => {
              await kafkaBus.publish(
                KAFKA_TOPICS.CONVERSATION_EVENTS,
                cmd.conversationId,
                sequenced,
                {
                  "x-trace-id": cmd.traceId,
                  "x-run-id": cmd.runId,
                  "x-user-id": cmd.userId,
                },
              );
            })
            .catch((err) => {
              void logSink.write({
                level: "error",
                code: "WORKER_AGENT_KAFKA_EVENT_PUBLISH_ERROR",
                runId: cmd.runId,
                conversationId: cmd.conversationId,
                seq,
                error: redact(err),
              });
            });
        };

        try {
          renewTimer = setInterval(() => {
            if (!lockHandle) return;
            void lock
              .renew(lockHandle, LOCK_TTL_MS)
              .then((renewed) => {
                if (!renewed) {
                  void logSink.write({
                    level: "warn",
                    code: "WORKER_AGENT_LOCK_LOST",
                    message: "会话分布式锁续租失败，中止当前运行以防脑裂",
                    runId: cmd.runId,
                    conversationId: cmd.conversationId,
                  });
                  abortController.abort(new Error("Distributed lock lost"));
                }
              })
              .catch((err) => {
                void logSink.write({
                  level: "warn",
                  code: "WORKER_AGENT_LOCK_RENEW_ERROR",
                  runId: cmd.runId,
                  error: redact(err),
                });
              });
          }, LOCK_RENEW_INTERVAL_MS);
          renewTimer.unref?.();

          unsubscribeCancel = await pubSub.subscribe(cancelChannel, (raw) => {
            try {
              const parsed = ConversationCancelSignalSchema.safeParse(
                JSON.parse(raw),
              );
              if (!parsed.success || parsed.data.runId === cmd.runId) {
                abortController.abort(new Error("Cancelled by user"));
              }
            } catch {
              abortController.abort(new Error("Cancelled by user"));
            }
          });

          // Check persistent cancellation flag both before and after subscribing
          // to eliminate any race window with POST /conversations/:id/cancel.
          const preCancelled = (await redis.get(cancelKey)) !== null;
          if (preCancelled) {
            abortController.abort(new Error("Cancelled prior to execution"));
          }

          await writeActiveState("running", 0, ACTIVE_RUN_TTL_SECONDS);

          const repos = createPgTenantRepositories(txManager, cmd.userId);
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
          const profileService = new ProfileService(
            repos.profile,
            repos.audit,
            clock,
            ids,
            repos.tx,
          );
          const mealLogService = new MealLogService(
            repos.mealLogs,
            repos.audit,
            clock,
            ids,
            repos.tx,
          );
          const conversationService = new ConversationService(
            repos.conversations,
            repos.pendingActions,
            repos.tx,
            clock,
            ids,
          );
          const pendingActionService = new PendingActionService(
            repos.pendingActions,
            repos.inventory,
            inventoryService,
            mealLogService,
            profileService,
            conversationService,
            repos.audit,
            repos.tx,
            clock,
            ids,
            shoppingListService,
          );

          const streamFn = options.streamFnFactory
            ? options.streamFnFactory(cmd)
            : createGatewayStreamFn(gatewayClient, () => ({
                traceId: cmd.traceId,
                correlationId: cmd.runId,
                userId: cmd.userId,
              }));

          const agentRuntime = new PiAgentRuntime({
            streamFn,
            chatTimeoutMs: options.chatTimeoutMs,
            audit: repos.audit,
            clock,
            ids,
          });

          const agentService = new AgentService(
            agentRuntime,
            repos.conversations,
            conversationService,
            inventoryService,
            mealLogService,
            profileService,
            pendingActionService,
            outboxRepo,
            repos.audit,
            clock,
            ids,
            {
              shoppingListService,
              tx: repos.tx,
              compactionConfig: options.compactionConfig,
            },
          );

          const result = await agentService.sendMessage(
            cmd.conversationId,
            cmd.content,
            {
              userId: cmd.userId,
              signal: abortController.signal,
              onEvent: (event) => {
                enqueueSequencedEvent(event);
              },
            },
          );

          await publishChain;

          if (result.cancelled) {
            terminalStatus = "cancelled";
            if (result.assistantMessage === null) {
              await creditService.refundOnFailureOrCacheHit({
                userId: cmd.userId,
                frozenCredits: CHAT_ESTIMATED_FREEZE_CREDITS,
                referenceType: "conversation_run",
                referenceId: cmd.runId,
                reason: "对话在产出正文前取消，退还预冻结额度",
              });
            } else {
              const actualCredits =
                await usageLedgerRepo.sumCreditsByCorrelationId(cmd.runId);
              await creditService.settleFromUsage({
                userId: cmd.userId,
                frozenCredits: CHAT_ESTIMATED_FREEZE_CREDITS,
                actualCredits,
                referenceType: "conversation_run",
                referenceId: cmd.runId,
                reason: "对话部分生成后取消，按实际用量结算额度",
              });
            }
          } else {
            terminalStatus = "done";
            const actualCredits =
              await usageLedgerRepo.sumCreditsByCorrelationId(cmd.runId);
            await creditService.settleFromUsage({
              userId: cmd.userId,
              frozenCredits: CHAT_ESTIMATED_FREEZE_CREDITS,
              actualCredits,
              referenceType: "conversation_run",
              referenceId: cmd.runId,
              reason: "对话完成按实际用量结算额度",
            });
          }
        } catch (err) {
          terminalStatus = "error";
          const appErr =
            err instanceof AppError
              ? err
              : new AppError({
                  code: "INTERNAL_ERROR",
                  message:
                    err instanceof Error
                      ? redactString(err.message)
                      : "对话处理失败，请重试。",
                  statusCode: 500,
                  retryable: true,
                });

          await logSink.write({
            level: "error",
            code: "WORKER_AGENT_RUN_FAILED",
            runId: cmd.runId,
            conversationId: cmd.conversationId,
            errorCode: appErr.code,
            error: redact(err),
          });

          enqueueSequencedEvent({
            type: "error",
            code: appErr.code,
            message: appErr.message,
            retryable: appErr.retryable,
          });
          await publishChain;

          await creditService
            .refundOnFailureOrCacheHit({
              userId: cmd.userId,
              frozenCredits: CHAT_ESTIMATED_FREEZE_CREDITS,
              referenceType: "conversation_run",
              referenceId: cmd.runId,
              reason: "对话执行失败，退还预冻结额度",
            })
            .catch((refundErr) => {
              void logSink.write({
                level: "error",
                code: "WORKER_AGENT_CREDIT_REFUND_FAILED",
                runId: cmd.runId,
                error: redact(refundErr),
              });
            });
        } finally {
          inFlightControllers.delete(cmd.runId);
          if (renewTimer) {
            clearInterval(renewTimer);
          }
          if (unsubscribeCancel) {
            await unsubscribeCancel().catch(() => {});
          }
          await Promise.all([
            publishChain.catch(() => {}),
            kafkaPublishChain.catch(() => {}),
          ]);

          // 1. 先将终态事件写入回放缓冲与 Kafka，确保断线重连可完整回放
          let terminalJson: string | null = null;
          if (pendingTerminalEvent) {
            const finalSeq = ++lastSeq;
            const sequencedTerminal: SequencedConversationEvent = {
              runId: cmd.runId,
              traceId: cmd.traceId,
              userId: cmd.userId,
              conversationId: cmd.conversationId,
              seq: finalSeq,
              event: pendingTerminalEvent,
              timestamp: clock.now().toISOString(),
            };
            terminalJson = JSON.stringify(sequencedTerminal);
            await pubSub
              .appendRunEvent(cmd.runId, terminalJson, RUN_EVENTS_TTL_SECONDS)
              .catch((err) => {
                void logSink.write({
                  level: "error",
                  code: "WORKER_AGENT_TERMINAL_APPEND_ERROR",
                  runId: cmd.runId,
                  conversationId: cmd.conversationId,
                  seq: finalSeq,
                  error: redact(err),
                });
              });
            await kafkaBus
              .publish(
                KAFKA_TOPICS.CONVERSATION_EVENTS,
                cmd.conversationId,
                sequencedTerminal,
                {
                  "x-trace-id": cmd.traceId,
                  "x-run-id": cmd.runId,
                  "x-user-id": cmd.userId,
                },
              )
              .catch((err) => {
                void logSink.write({
                  level: "error",
                  code: "WORKER_AGENT_TERMINAL_KAFKA_ERROR",
                  runId: cmd.runId,
                  conversationId: cmd.conversationId,
                  seq: finalSeq,
                  error: redact(err),
                });
              });
          }

          // 2. 在向在线 SSE 推送终态事件前，先完成终态标记、清理活跃集合与释放分布式锁
          await writeActiveState(
            terminalStatus,
            lastSeq,
            TERMINAL_RUN_TTL_SECONDS,
          ).catch(() => {});
          await redis.srem(userActiveRunsKey, cmd.runId).catch(() => {});
          await lock.release(lockHandle).catch(() => {});

          // 3. 最后广播终态事件唤醒在线 SSE 订阅者：此时客户端立即发起下一轮请求绝不会撞 409
          if (terminalJson) {
            await pubSub.publish(eventsChannel, terminalJson).catch((err) => {
              void logSink.write({
                level: "error",
                code: "WORKER_AGENT_TERMINAL_PUBLISH_ERROR",
                runId: cmd.runId,
                conversationId: cmd.conversationId,
                seq: lastSeq,
                error: redact(err),
              });
            });
          }
        }
      },
    );
  };

  const start = async (): Promise<void> => {
    if (options.ensureKafkaTopics !== false) {
      await kafkaBus.ensureTopics();
    }
    subscription = await kafkaBus.subscribe<ConversationCommandEvent>({
      topic: KAFKA_TOPICS.CONVERSATION_COMMANDS,
      groupId,
      handler: async (msg) => {
        if (shuttingDown) {
          throw new AppError({
            code: "SERVICE_UNAVAILABLE",
            message: "worker-agent 正在优雅停机。",
            statusCode: 503,
            retryable: true,
          });
        }
        const task = processCommand(msg.value);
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
        const timer = setTimeout(() => {
          for (const controller of inFlightControllers.values()) {
            controller.abort(new Error("Worker shutdown grace timeout"));
          }
          finish();
        }, Math.max(50, graceMs));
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
    processCommand,
    beginShutdown,
    close,
  };
}
