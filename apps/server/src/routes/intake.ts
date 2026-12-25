import crypto from "node:crypto";
import { streamSSE } from "hono/streaming";
import {
  CreateReceiptJobInputSchema,
  MAX_RECEIPT_IMAGE_BYTES,
  ReceiptJobProgressEventSchema,
  ReceiptUploadPresignRequestSchema,
  type ReceiptJob,
  type ReceiptJobPayload,
  type ReceiptJobProgressEvent,
} from "@agent-meal/protocol";
import { AppError, getTraceContext } from "@agent-meal/core";
import { KAFKA_TOPICS } from "@agent-meal/adapters";
import type { ServerHonoApp, ServerRouteDeps } from "./types.js";

const MIME_EXT_MAP: Record<"image/jpeg" | "image/png" | "image/webp", string> =
  {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
  };

function isValidUserReceiptObjectKey(
  userId: string,
  objectKey: string,
): { valid: boolean; traversal: boolean } {
  if (
    objectKey.includes("..") ||
    objectKey.includes("\\") ||
    objectKey.includes("\0") ||
    /%2e%2e|%5c|%00/i.test(objectKey)
  ) {
    return { valid: false, traversal: true };
  }
  const escapedUserId = userId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `^receipts/${escapedUserId}/[0-9]{4}-[0-9]{2}/[a-zA-Z0-9_-]+\\.(?:jpg|jpeg|png|webp)$`,
  );
  return { valid: re.test(objectKey), traversal: false };
}

function receiptJobChannel(jobId: string): string {
  return `receipt:job:${jobId}`;
}

export function registerIntakeRoutes(
  app: ServerHonoApp,
  deps: ServerRouteDeps,
): void {
  const {
    maxUserReceiptBytes,
    presignExpiresSeconds,
    sseKeepaliveMs,
    creditService,
    objectStorage,
    eventBus,
    pubSub,
    clock,
    ids,
    activeSseControllers,
    buildTenantServices,
  } = deps;

  app.post("/api/v1/receipt-uploads/presign", async (c) => {
    const user = c.get("user");
    const body = ReceiptUploadPresignRequestSchema.parse(await c.req.json());
    const tenant = buildTenantServices(user.id);

    const stats = await tenant.intakeService.getReceiptStorageStats();
    const incomingBytes = body.files.reduce(
      (sum, file) => sum + file.sizeBytes,
      0,
    );
    if (stats.unpurgedBytes + incomingBytes > maxUserReceiptBytes) {
      throw new AppError({
        code: "PAYLOAD_TOO_LARGE",
        message:
          "小票原图存储已达配额上限，请先前往「画像与设置」一键清理已确认或失败原图后再上传。",
        statusCode: 413,
        retryable: false,
        details: {
          unpurgedBytes: stats.unpurgedBytes,
          incomingBytes,
          maxUserReceiptBytes,
        },
      });
    }

    const yyyyMm = clock.now().toISOString().slice(0, 7);
    const targets = await Promise.all(
      body.files.map(async (file) => {
        const ext = MIME_EXT_MAP[file.contentType];
        const objectKey = `receipts/${user.id}/${yyyyMm}/${crypto.randomUUID()}.${ext}`;
        const signed = await objectStorage.createPresignedUploadUrl({
          objectKey,
          contentType: file.contentType,
          maxBytes: file.sizeBytes,
          expiresInSeconds: presignExpiresSeconds,
        });
        return {
          objectKey,
          uploadUrl: signed.uploadUrl,
          method: "PUT" as const,
          headers: signed.headers,
          expiresAt: signed.expiresAt,
        };
      }),
    );

    return c.json({ targets });
  });

  app.post("/api/v1/receipt-jobs", async (c) => {
    const user = c.get("user");
    const body = CreateReceiptJobInputSchema.parse(await c.req.json());

    for (const objectKey of body.objectKeys) {
      const check = isValidUserReceiptObjectKey(user.id, objectKey);
      if (check.traversal) {
        throw new AppError({
          code: "PATH_TRAVERSAL_BLOCKED",
          message: "非法的对象存储路径。",
          statusCode: 403,
        });
      }
      if (!check.valid) {
        throw new AppError({
          code: objectKey.startsWith("receipts/usr_")
            ? "FORBIDDEN"
            : "VALIDATION_ERROR",
          message: `非法的 objectKey 或无权访问该对象: ${objectKey}`,
          statusCode: objectKey.startsWith("receipts/usr_") ? 403 : 400,
        });
      }
    }

    let totalHeadBytes = 0;
    for (const objectKey of body.objectKeys) {
      const head = await objectStorage.headObject(objectKey);
      if (!head.exists || head.sizeBytes <= 0) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: `上传的对象不存在或为空，请重新上传: ${objectKey}`,
          statusCode: 400,
        });
      }
      if (head.sizeBytes > MAX_RECEIPT_IMAGE_BYTES) {
        throw new AppError({
          code: "PAYLOAD_TOO_LARGE",
          message: "上传图片超过 10MB 限制。",
          statusCode: 413,
        });
      }
      totalHeadBytes += head.sizeBytes;
    }

    const tenant = buildTenantServices(user.id);
    const stats = await tenant.intakeService.getReceiptStorageStats();
    if (stats.unpurgedBytes + totalHeadBytes > maxUserReceiptBytes) {
      throw new AppError({
        code: "PAYLOAD_TOO_LARGE",
        message:
          "小票原图存储已达配额上限，请先前往「画像与设置」一键清理已确认或失败原图后再上传。",
        statusCode: 413,
        retryable: false,
        details: {
          unpurgedBytes: stats.unpurgedBytes,
          incomingBytes: totalHeadBytes,
          maxUserReceiptBytes,
        },
      });
    }

    const nowIso = clock.now().toISOString();
    const jobId = ids.nextId("job");
    const freeze = await creditService.freezeForVision(user.id, jobId);

    const jobToCreate: ReceiptJob = {
      id: jobId,
      userId: user.id,
      sourceType: body.sourceType,
      objectKeys: body.objectKeys,
      status: "queued",
      draftId: null,
      currentStage: null,
      currentOperator: null,
      errorCode: null,
      errorMessage: null,
      creditReservationId: freeze.reservationId,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };

    let createdJob: ReceiptJob;
    try {
      createdJob = await tenant.repos.receiptJobs.create(jobToCreate);
    } catch (err) {
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "receipt_job",
          referenceId: jobId,
          reason: "小票识别任务创建失败退还额度",
        })
        .catch(() => {});
      throw err;
    }

    const trace = getTraceContext();
    const payload: ReceiptJobPayload = {
      jobId,
      traceId: trace?.traceId ?? ids.nextId("trc"),
      requestId: trace?.requestId ?? ids.nextId("req"),
      userId: user.id,
      sourceType: body.sourceType,
      objectKeys: body.objectKeys,
      creditReservationId: freeze.reservationId,
      createdAt: nowIso,
    };

    try {
      await eventBus.publish(KAFKA_TOPICS.RECEIPT_JOBS, jobId, payload, {
        "x-trace-id": payload.traceId,
        "x-request-id": payload.requestId,
        "x-user-id": user.id,
      });
    } catch (err) {
      const failIso = clock.now().toISOString();
      await tenant.repos.receiptJobs
        .markFailed(
          jobId,
          "SERVICE_UNAVAILABLE",
          "小票识别任务入队失败，请稍后重试。",
          failIso,
        )
        .catch(() => {});
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "receipt_job",
          referenceId: jobId,
          reason: "小票识别任务投递 Kafka 失败退还额度",
        })
        .catch(() => {});

      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "小票识别任务入队失败，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    }

    return c.json(
      {
        jobId: createdJob.id,
        status: createdJob.status,
        job: createdJob,
      },
      202,
    );
  });

  app.get("/api/v1/receipt-jobs/:id", async (c) => {
    const user = c.get("user");
    const tenant = buildTenantServices(user.id);
    const job = await tenant.repos.receiptJobs.findById(c.req.param("id"));
    if (!job) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到小票识别任务: ${c.req.param("id")}`,
        statusCode: 404,
      });
    }
    return c.json({ job });
  });

  app.get("/api/v1/receipt-jobs/:id/stream", async (c) => {
    const user = c.get("user");
    const jobId = c.req.param("id");
    const tenant = buildTenantServices(user.id);

    const bufferedEvents: ReceiptJobProgressEvent[] = [];
    let liveHandler: ((ev: ReceiptJobProgressEvent) => void) | null = null;
    const unsubscribe = await pubSub.subscribe(
      receiptJobChannel(jobId),
      (rawMsg) => {
        try {
          const parsed = ReceiptJobProgressEventSchema.safeParse(
            JSON.parse(rawMsg),
          );
          if (!parsed.success) return;
          if (liveHandler) {
            liveHandler(parsed.data);
          } else {
            bufferedEvents.push(parsed.data);
          }
        } catch {
          // ignore malformed event frames
        }
      },
    );

    let job: ReceiptJob | null;
    try {
      job = await tenant.repos.receiptJobs.findById(jobId);
    } catch (err) {
      await unsubscribe().catch(() => {});
      throw err;
    }

    if (!job) {
      await unsubscribe().catch(() => {});
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到小票识别任务: ${jobId}`,
        statusCode: 404,
      });
    }

    const streamAbortController = new AbortController();
    activeSseControllers.add(streamAbortController);

    return streamSSE(c, async (stream) => {
      let streamAborted = false;
      let terminalEnqueued = false;
      let writeChain: Promise<void> = Promise.resolve();
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const abortLocalStream = () => {
        if (streamAborted) return;
        streamAborted = true;
        resolveDone();
      };

      const finishLocalStream = () => {
        terminalEnqueued = true;
        resolveDone();
      };

      const enqueueWrite = (fn: () => Promise<unknown>) => {
        writeChain = writeChain
          .then(async () => {
            if (streamAborted || stream.aborted) return;
            await fn();
          })
          .catch(() => {
            abortLocalStream();
          });
      };

      const emitEvent = (ev: ReceiptJobProgressEvent) => {
        if (terminalEnqueued || streamAborted) return;
        enqueueWrite(() =>
          stream.writeSSE({
            event: ev.type,
            data: JSON.stringify(ev),
          }),
        );
        if (ev.type === "job_completed" || ev.type === "job_failed") {
          finishLocalStream();
        }
      };

      const keepaliveTimer = setInterval(() => {
        if (!terminalEnqueued && !streamAborted) {
          enqueueWrite(() => stream.write(": ping\n\n"));
        }
      }, sseKeepaliveMs);
      keepaliveTimer.unref?.();

      if (c.req.raw.signal.aborted || streamAbortController.signal.aborted) {
        abortLocalStream();
      } else {
        c.req.raw.signal.addEventListener("abort", abortLocalStream, {
          once: true,
        });
        streamAbortController.signal.addEventListener(
          "abort",
          abortLocalStream,
          { once: true },
        );
      }
      stream.onAbort(abortLocalStream);

      try {
        if (job.status === "succeeded" && job.draftId) {
          const draft = await tenant.repos.drafts
            .findDraftById(job.draftId)
            .catch(() => null);
          emitEvent({
            type: "job_status",
            jobId: job.id,
            status: job.status,
            stage: job.currentStage,
            operator: job.currentOperator,
          });
          emitEvent({
            type: "job_completed",
            jobId: job.id,
            draftId: job.draftId,
            cacheHit: Boolean(draft?.cacheHit),
          });
        } else if (job.status === "failed") {
          emitEvent({
            type: "job_status",
            jobId: job.id,
            status: job.status,
            stage: job.currentStage,
            operator: job.currentOperator,
          });
          emitEvent({
            type: "job_failed",
            jobId: job.id,
            code: job.errorCode ?? "VLM_EXTRACTION_FAILED",
            message: job.errorMessage ?? "小票识别失败，请重试。",
            retryable: true,
          });
        } else {
          emitEvent({
            type: "job_status",
            jobId: job.id,
            status: job.status,
            stage: job.currentStage,
            operator: job.currentOperator,
          });

          for (const buffered of bufferedEvents) {
            if (terminalEnqueued || streamAborted) break;
            emitEvent(buffered);
          }

          if (!terminalEnqueued && !streamAborted) {
            liveHandler = emitEvent;
            await donePromise;
          }
        }
        await writeChain;
      } finally {
        clearInterval(keepaliveTimer);
        streamAborted = true;
        liveHandler = null;
        await unsubscribe().catch(() => {});
        c.req.raw.signal.removeEventListener("abort", abortLocalStream);
        streamAbortController.signal.removeEventListener(
          "abort",
          abortLocalStream,
        );
        activeSseControllers.delete(streamAbortController);
      }
    });
  });

  app.get("/api/v1/intake-drafts/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const draft = await tenant.intakeService.getDraft(c.req.param("id"));
    return c.json({ draft });
  });

  app.post("/api/v1/intake-drafts/:id/confirm", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.intakeService.confirmDraft(
      c.req.param("id"),
      body,
    );
    return c.json(result);
  });

  app.get("/api/v1/privacy/receipts", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const stats = await tenant.intakeService.getReceiptStorageStats();
    return c.json({ stats });
  });

  app.post("/api/v1/privacy/receipts/purge", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.intakeService.purgeReceiptImages(body);
    return c.json(result);
  });
}
