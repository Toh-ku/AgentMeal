import crypto from "node:crypto";
import { z } from "zod";
import {
  AppError,
  AuthService,
  CreditService,
  IntakeService,
  InventoryService,
  ShoppingListService,
  StdoutJsonLogSink,
  VISION_ESTIMATED_FREEZE_CREDITS,
  redact,
  runWithTraceContext,
  type Clock,
  type IdGenerator,
  type LogSink,
  type ObjectStorage,
  type VisionIntakeProvider,
} from "@agent-meal/core";
import {
  KafkaEventBus,
  MinioObjectStorage,
  PgControlRepository,
  PgCreditRepository,
  PgOutboxRepository,
  PgReceiptJobRepository,
  PgTransactionManager,
  RedisDistributedLock,
  RedisPubSub,
  ScryptPasswordHasher,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  runPgMigrations,
  type MinioObjectStorageOptions,
  type PgPools,
} from "@agent-meal/adapters";

type RedisClient = ReturnType<typeof createRedisClient>;

export const CronSubcommandSchema = z.enum([
  "bootstrap",
  "reminders-sweep",
  "cleanup-expired",
  "cleanup-orphan-objects",
  "all",
]);
export type CronSubcommand = z.infer<typeof CronSubcommandSchema>;

const CRON_LOCK_TTL_MS = 120_000;
const CRON_LOCK_RENEW_INTERVAL_MS = 40_000;
const DEFAULT_RECEIPT_JOB_STALE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_AUDIT_RETENTION_DAYS = 180;
const ORPHAN_OBJECT_GRACE_MS = 24 * 60 * 60 * 1000; // 24 hours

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

function parseNonNegativeIntEnv(raw?: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const val = Number(raw);
  return Number.isFinite(val) && val >= 0 ? Math.floor(val) : undefined;
}

const FAIL_CLOSED_VISION_PROVIDER: VisionIntakeProvider = {
  async extractReceipt() {
    throw new AppError({
      code: "SERVICE_UNAVAILABLE",
      message: "Cron job does not support vision extraction.",
      statusCode: 503,
      retryable: false,
    });
  },
};

export interface BootstrapResult {
  appliedMigrations: string[];
  skippedMigrations: string[];
  bucketEnsured: boolean;
  topicsEnsured: boolean;
  seededAdminUsername: string | null;
}

export interface RemindersSweepResult {
  skipped: boolean;
  enqueuedCount: number;
}

export interface CleanupExpiredResult {
  skipped: boolean;
  purgedSessions: number;
  expiredPendingActions: number;
  deletedAudits: number;
  deletedAdminAudits: number;
}

export interface CleanupOrphanObjectsResult {
  skipped: boolean;
  timedOutJobs: number;
  purgedRetentionReceipts: number;
  purgedOrphanDbReceipts: number;
  purgedOrphanObjects: number;
}

export interface CronAllResult {
  remindersSweep: RemindersSweepResult;
  cleanupExpired: CleanupExpiredResult;
  cleanupOrphanObjects: CleanupOrphanObjectsResult;
}

export interface CronRunnerOptions {
  pgPools?: PgPools;
  redis?: RedisClient;
  redisPubSub?: RedisPubSub;
  objectStorage?: ObjectStorage;
  objectStorageOptions?: MinioObjectStorageOptions;
  receiptRetentionDays?: number | null;
  auditRetentionDays?: number | null;
  receiptJobStaleTimeoutMs?: number;
  adminCredentials?: { username: string; password: string };
  defaultInitialCredits?: number;
  clock?: Clock;
  ids?: IdGenerator;
  logSink?: LogSink;
}

export interface CronRunner {
  runBootstrap: () => Promise<BootstrapResult>;
  runRemindersSweep: () => Promise<RemindersSweepResult>;
  runCleanupExpired: () => Promise<CleanupExpiredResult>;
  runCleanupOrphanObjects: () => Promise<CleanupOrphanObjectsResult>;
  run: (
    subcommand: CronSubcommand,
  ) => Promise<
    | BootstrapResult
    | RemindersSweepResult
    | CleanupExpiredResult
    | CleanupOrphanObjectsResult
    | CronAllResult
  >;
  close: () => Promise<void>;
}

export function createCronRunner(options: CronRunnerOptions = {}): CronRunner {
  const ownsPgPools = !options.pgPools;
  const ownsRedis = !options.redis;
  const ownsPubSub = !options.redisPubSub;

  const pgPools = options.pgPools ?? createPgPools();
  const txManager = new PgTransactionManager(pgPools);
  const redis = options.redis ?? createRedisClient();
  const pubSub = options.redisPubSub ?? new RedisPubSub();
  const objectStorage =
    options.objectStorage ??
    new MinioObjectStorage(options.objectStorageOptions);

  const clock: Clock = options.clock ?? { now: () => new Date() };
  const ids = options.ids ?? createIdGenerator();
  const logSink =
    options.logSink ?? new StdoutJsonLogSink({ defaultService: "cron" });

  const lock = new RedisDistributedLock(redis);
  const controlRepo = new PgControlRepository(txManager);
  const creditRepo = new PgCreditRepository(txManager);
  const outboxRepo = new PgOutboxRepository(txManager);
  const receiptJobRepo = new PgReceiptJobRepository(txManager);
  const creditService = new CreditService(
    creditRepo,
    controlRepo,
    clock,
    ids,
    txManager,
  );

  const receiptRetentionDays =
    options.receiptRetentionDays !== undefined
      ? options.receiptRetentionDays
      : (parsePositiveIntEnv(process.env.AGENTMEAL_RECEIPT_RETENTION_DAYS) ??
        null);

  const auditRetentionDays =
    options.auditRetentionDays !== undefined
      ? options.auditRetentionDays === null
        ? 0
        : Math.max(0, Math.floor(options.auditRetentionDays))
      : (parseNonNegativeIntEnv(process.env.AGENTMEAL_AUDIT_RETENTION_DAYS) ??
        DEFAULT_AUDIT_RETENTION_DAYS);

  const receiptJobStaleTimeoutMs = Math.max(
    1_000,
    options.receiptJobStaleTimeoutMs ??
      parsePositiveIntEnv(process.env.RECEIPT_JOB_STALE_TIMEOUT_MS) ??
      DEFAULT_RECEIPT_JOB_STALE_TIMEOUT_MS,
  );

  const createTenantIntakeService = (userId: string): IntakeService => {
    const repos = createPgTenantRepositories(txManager, userId);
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
    return new IntakeService(
      repos.drafts,
      repos.inventory,
      repos.audit,
      repos.tx,
      objectStorage,
      FAIL_CLOSED_VISION_PROVIDER,
      clock,
      ids,
      shoppingListService,
      { profileRepo: repos.profile },
    );
  };

  const withCronLock = async <T extends { skipped: boolean }>(
    subcommand: Exclude<CronSubcommand, "all">,
    skippedValue: T,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const lockKey = `cron:${subcommand}`;
    const handle = await lock.acquire(lockKey, CRON_LOCK_TTL_MS);
    if (!handle) {
      await logSink.write({
        level: "info",
        code: "CRON_LOCK_SKIPPED",
        message: `定时任务 ${subcommand} 已有其他实例在执行，本次跳过防重入`,
        subcommand,
      });
      return skippedValue;
    }

    const renewTimer = setInterval(() => {
      void lock.renew(handle, CRON_LOCK_TTL_MS).catch((err) => {
        void logSink.write({
          level: "warn",
          code: "CRON_LOCK_RENEW_ERROR",
          subcommand,
          error: redact(err),
        });
      });
    }, CRON_LOCK_RENEW_INTERVAL_MS);
    renewTimer.unref?.();

    try {
      return await runWithTraceContext(
        {
          traceId: ids.nextId("trc"),
          requestId: ids.nextId("cron"),
          service: "cron",
        },
        fn,
      );
    } finally {
      clearInterval(renewTimer);
      await lock.release(handle).catch(() => {});
    }
  };

  const runRemindersSweep = async (): Promise<RemindersSweepResult> => {
    return withCronLock<RemindersSweepResult>(
      "reminders-sweep",
      { skipped: true, enqueuedCount: 0 },
      async () => {
        const nowIso = clock.now().toISOString();
        const dueUserIds =
          (await controlRepo.listDueReminderUserIds?.(nowIso)) ?? [];

        let enqueuedCount = 0;
        for (const userId of dueUserIds) {
          await outboxRepo.append({
            id: ids.nextId("out"),
            aggregateType: "ReminderSettings",
            aggregateId: userId,
            eventType: "reminder.expiring_due",
            userId,
            payload: { userId, sweptAt: nowIso },
            createdAt: nowIso,
          });
          enqueuedCount += 1;
        }

        await logSink.write({
          level: "info",
          code: "CRON_REMINDERS_SWEEP_DONE",
          enqueuedCount,
        });

        return { skipped: false, enqueuedCount };
      },
    );
  };

  const runCleanupExpired = async (): Promise<CleanupExpiredResult> => {
    return withCronLock<CleanupExpiredResult>(
      "cleanup-expired",
      {
        skipped: true,
        purgedSessions: 0,
        expiredPendingActions: 0,
        deletedAudits: 0,
        deletedAdminAudits: 0,
      },
      async () => {
        const now = clock.now();
        const nowMs = now.getTime();
        const nowIso = now.toISOString();
        const sessionCutoffIso = new Date(
          nowMs - 24 * 60 * 60 * 1000,
        ).toISOString();

        const purgedSessions =
          await controlRepo.deleteExpiredSessions(sessionCutoffIso);
        const expiredPendingActions =
          (await controlRepo.expirePendingActions?.(nowIso)) ?? 0;

        let deletedAudits = 0;
        let deletedAdminAudits = 0;
        if (auditRetentionDays > 0 && controlRepo.pruneOldRetentionRecords) {
          const auditCutoffIso = new Date(
            nowMs - auditRetentionDays * 24 * 60 * 60 * 1000,
          ).toISOString();
          const pruned = await controlRepo.pruneOldRetentionRecords({
            cutoffIso: auditCutoffIso,
          });
          deletedAudits = pruned.deletedAudits;
          deletedAdminAudits = pruned.deletedAdminAudits;
        }

        await logSink.write({
          level: "info",
          code: "CRON_CLEANUP_EXPIRED_DONE",
          purgedSessions,
          expiredPendingActions,
          deletedAudits,
          deletedAdminAudits,
        });

        return {
          skipped: false,
          purgedSessions,
          expiredPendingActions,
          deletedAudits,
          deletedAdminAudits,
        };
      },
    );
  };

  const runCleanupOrphanObjects =
    async (): Promise<CleanupOrphanObjectsResult> => {
      return withCronLock<CleanupOrphanObjectsResult>(
        "cleanup-orphan-objects",
        {
          skipped: true,
          timedOutJobs: 0,
          purgedRetentionReceipts: 0,
          purgedOrphanDbReceipts: 0,
          purgedOrphanObjects: 0,
        },
        async () => {
          const now = clock.now();
          const nowMs = now.getTime();
          const nowIso = now.toISOString();

          // 1. Reclaim stale receipt_jobs and refund frozen credits
          let timedOutJobs = 0;
          const staleBeforeIso = new Date(
            nowMs - receiptJobStaleTimeoutMs,
          ).toISOString();
          while (true) {
            const staleJobs = await receiptJobRepo.claimStaleJobs(
              staleBeforeIso,
              50,
            );
            if (staleJobs.length === 0) break;

            let transitionedInBatch = 0;
            for (const job of staleJobs) {
              const failed = await receiptJobRepo.markFailed(
                job.id,
                "MODEL_TIMEOUT",
                "小票识别任务处理超时，已自动失败并退还预冻结额度。",
                nowIso,
              );
              if (!failed) continue;
              transitionedInBatch += 1;
              timedOutJobs += 1;

              await creditService.refundOnFailureOrCacheHit({
                userId: job.userId,
                frozenCredits: VISION_ESTIMATED_FREEZE_CREDITS,
                referenceType: "receipt_job",
                referenceId: job.id,
                reason: "小票识别任务超时，定时任务自动退还预冻结额度",
              });

              await pubSub
                .publish(
                  `receipt:job:${job.id}`,
                  JSON.stringify({
                    type: "job_failed",
                    jobId: job.id,
                    code: "MODEL_TIMEOUT",
                    message:
                      "小票识别任务处理超时，已自动失败并退还预冻结额度。",
                    retryable: true,
                  }),
                )
                .catch(() => {});
            }

            if (transitionedInBatch === 0 || staleJobs.length < 50) {
              break;
            }
          }

          // 2. Retention-based receipt image purge
          let purgedRetentionReceipts = 0;
          if (receiptRetentionDays && receiptRetentionDays > 0) {
            const olderThanIso = new Date(
              nowMs - receiptRetentionDays * 24 * 60 * 60 * 1000,
            ).toISOString();
            const candidateUserIds =
              (await controlRepo.listUsersWithOldReceipts?.(olderThanIso)) ??
              [];
            for (const userId of candidateUserIds) {
              const intakeService = createTenantIntakeService(userId);
              const res = await intakeService.purgeReceiptImages(
                {
                  olderThanDays: receiptRetentionDays,
                  includeFailed: false,
                },
                { actor: "system", includeCancelled: true },
              );
              purgedRetentionReceipts += res.purgedCount;
            }
          }

          // 3. Orphan DB receipt_images purge (24h grace)
          let purgedOrphanDbReceipts = 0;
          const orphanDbCutoffIso = new Date(
            nowMs - ORPHAN_OBJECT_GRACE_MS,
          ).toISOString();
          const orphanUserIds =
            (await controlRepo.listUsersWithOrphanReceipts?.(
              orphanDbCutoffIso,
            )) ?? [];
          for (const userId of orphanUserIds) {
            const intakeService = createTenantIntakeService(userId);
            const res = await intakeService.purgeOrphanReceiptImages(24);
            purgedOrphanDbReceipts += res.purgedCount;
          }

          // 4. Orphan MinIO objects cleanup with 24h lastModifiedAt grace window
          let purgedOrphanObjects = 0;
          const activeKeys =
            (await controlRepo.listActiveReceiptObjectKeys?.()) ??
            new Set<string>();
          const storedObjects = await objectStorage.listObjects("receipts/");
          const orphanObjCutoffMs = nowMs - ORPHAN_OBJECT_GRACE_MS;

          for (const obj of storedObjects) {
            if (activeKeys.has(obj.objectKey)) continue;
            if (obj.lastModifiedAt.getTime() > orphanObjCutoffMs) continue;
            await objectStorage.deleteObject(obj.objectKey);
            purgedOrphanObjects += 1;
          }

          await logSink.write({
            level: "info",
            code: "CRON_CLEANUP_ORPHAN_OBJECTS_DONE",
            timedOutJobs,
            purgedRetentionReceipts,
            purgedOrphanDbReceipts,
            purgedOrphanObjects,
          });

          return {
            skipped: false,
            timedOutJobs,
            purgedRetentionReceipts,
            purgedOrphanDbReceipts,
            purgedOrphanObjects,
          };
        },
      );
    };

  const runBootstrap = async (): Promise<BootstrapResult> => {
    const traceId = `trc_${crypto.randomBytes(8).toString("hex")}`;
    return runWithTraceContext(
      { traceId, requestId: ids.nextId("req"), service: "cron" },
      async () => {
      const migrationResult = await runPgMigrations(pgPools.systemPool);

      let bucketEnsured = false;
      if ("ensureBucket" in objectStorage && typeof objectStorage.ensureBucket === "function") {
        await (objectStorage as MinioObjectStorage).ensureBucket();
        bucketEnsured = true;
      }

      const eventBus = new KafkaEventBus({
        clientId: process.env.KAFKA_CLIENT_ID ?? "agentmeal-bootstrap",
      });
      let topicsEnsured = false;
      try {
        await eventBus.ensureTopics();
        topicsEnsured = true;
      } finally {
        await eventBus.close().catch(() => {});
      }

      const adminUsername =
        options.adminCredentials?.username ??
        process.env.AGENTMEAL_ADMIN_USERNAME?.trim();
      const adminPassword =
        options.adminCredentials?.password ??
        process.env.AGENTMEAL_ADMIN_PASSWORD;

      let seededAdminUsername: string | null = null;
      if (adminUsername && adminPassword) {
        const creditService = new CreditService(
          creditRepo,
          controlRepo,
          clock,
          ids,
          txManager,
          {
            defaultInitialCredits:
              options.defaultInitialCredits ??
              parseNonNegativeIntEnv(process.env.AGENTMEAL_INITIAL_CREDITS),
          },
        );
        const authService = new AuthService(
          controlRepo,
          txManager,
          new ScryptPasswordHasher(),
          clock,
          ids,
          creditService,
        );
        const seeded = await authService.ensureSeedAdmin(
          adminUsername,
          adminPassword,
        );
        seededAdminUsername = seeded?.username ?? null;
      }

      await logSink.write({
        level: "info",
        code: "BOOTSTRAP_COMPLETED",
        appliedMigrations: migrationResult.applied,
        skippedMigrations: migrationResult.skipped,
        bucketEnsured,
        topicsEnsured,
        seededAdminUsername,
      });

      return {
        appliedMigrations: migrationResult.applied,
        skippedMigrations: migrationResult.skipped,
        bucketEnsured,
        topicsEnsured,
        seededAdminUsername,
      };
    });
  };

  const run = async (subcommand: CronSubcommand) => {
    switch (subcommand) {
      case "bootstrap":
        return runBootstrap();
      case "reminders-sweep":
        return runRemindersSweep();
      case "cleanup-expired":
        return runCleanupExpired();
      case "cleanup-orphan-objects":
        return runCleanupOrphanObjects();
      case "all": {
        const remindersSweep = await runRemindersSweep();
        const cleanupExpired = await runCleanupExpired();
        const cleanupOrphanObjects = await runCleanupOrphanObjects();
        return {
          remindersSweep,
          cleanupExpired,
          cleanupOrphanObjects,
        };
      }
    }
  };

  const close = async (): Promise<void> => {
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
    runBootstrap,
    runRemindersSweep,
    runCleanupExpired,
    runCleanupOrphanObjects,
    run,
    close,
  };
}
