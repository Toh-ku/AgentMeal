import crypto from "node:crypto";
import dns from "node:dns/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreditService, VISION_ESTIMATED_FREEZE_CREDITS } from "@agent-meal/core";
import {
  HttpWebhookSender,
  PgControlRepository,
  PgCreditRepository,
  PgOutboxRepository,
  PgReceiptJobRepository,
  RedisDistributedLock,
} from "@agent-meal/adapters";
import {
  SseStreamReader,
  createValidPngBytes,
  extractCookie,
  startDistributedStack,
  waitUntil,
  type DistributedStack,
} from "../helpers/distributed-stack.js";

describe("Distributed E2E: Idempotency, Rate Limiting, Gateway Fallback, Outbox Relay & CronJob", () => {
  let stack: DistributedStack;
  let webhookServer: http.Server;
  let webhookPort = 0;
  const receivedWebhooks: Array<{
    path: string;
    headers: http.IncomingHttpHeaders;
    body: unknown;
  }> = [];

  beforeAll(async () => {
    webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        receivedWebhooks.push({
          path: req.url ?? "/",
          headers: req.headers,
          body: raw ? JSON.parse(raw) : null,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => {
      webhookServer.listen(0, "127.0.0.1", () => {
        webhookPort = (webhookServer.address() as AddressInfo).port;
        resolve();
      });
    });

    const webhookSender = new HttpWebhookSender({
      allowInsecureLocalForTest: false,
      dnsLookup: async (hostname) => {
        if (hostname === "webhook.agentmeal.test") {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return dns.lookup(hostname, { all: true });
      },
      fetchFn: async (input, init) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (urlStr.startsWith("https://webhook.agentmeal.test/")) {
          const parsed = new URL(urlStr);
          return fetch(
            `http://127.0.0.1:${webhookPort}${parsed.pathname}${parsed.search}`,
            init,
          );
        }
        return fetch(input, init);
      },
    });

    stack = await startDistributedStack({
      reminderTestRateLimit: { maxRequests: 2, windowMs: 30_000 },
      compactionConfig: {
        triggerMessageCount: 4,
        triggerTokenThreshold: 100_000,
        keepRecentMessages: 2,
      },
      outboxPollIntervalMs: 150,
      circuitBreaker: {
        failureThreshold: 2,
        windowMs: 30_000,
        openDurationMs: 5_000,
        halfOpenSuccessThreshold: 1,
      },
      webhookSender,
    });
  }, 60_000);

  afterAll(async () => {
    await stack?.cleanup();
    await new Promise<void>((resolve) => webhookServer?.close(() => resolve()));
  }, 30_000);

  it(
    "E2E-DIST-GATEWAY-FALLBACK + E2E-DIST-OUTBOX-CRON: verifies Idempotency-Key, Redis rate limit 429, Gateway primary->backup fallback, Outbox compaction + webhook delivery, and CronJob lock/grace/stale cleanup",
    async () => {
      const suffix = stack.stackId;

      // Bootstrap admin + register regular user
      const bootRes = await fetch(`${stack.api1Url}/api/v1/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: `e2e_dist_c_adm_${suffix}`,
          password: "AdminPassword123!",
        }),
      });
      expect(bootRes.status).toBe(201);
      const adminCookie = extractCookie(bootRes);
      const adminUser = ((await bootRes.json()) as { user: { id: string } })
        .user;
      stack.trackUserId(adminUser.id);

      const invRes = await fetch(`${stack.api1Url}/api/v1/admin/invites`, {
        method: "POST",
        headers: {
          Cookie: adminCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxUses: 2 }),
      });
      const { invite } = (await invRes.json()) as { invite: { code: string } };

      const regRes = await fetch(`${stack.api2Url}/api/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: `e2e_dist_c_usr_${suffix}`,
          password: "UserPassword123!",
          inviteCode: invite.code,
        }),
      });
      expect(regRes.status).toBe(201);
      const userCookie = extractCookie(regRes);
      const user = ((await regRes.json()) as { user: { id: string } }).user;
      stack.trackUserId(user.id);

      // 1. Idempotency-Key replay across api-1 -> api-2 & 409 IDEMPOTENCY_CONFLICT
      const idemKey = `idem_credits_${suffix}`;
      const adj1 = await fetch(
        `${stack.api1Url}/api/v1/admin/users/${user.id}/credits`,
        {
          method: "POST",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
            "Idempotency-Key": idemKey,
          },
          body: JSON.stringify({ deltaCredits: 500, reason: "跨副本幂等测试" }),
        },
      );
      expect(adj1.status).toBe(200);
      expect(
        ((await adj1.json()) as { account: { balanceCredits: number } }).account
          .balanceCredits,
      ).toBe(10_500);

      // Replay on api-2 -> replayed response, balance remains 10_500
      const adjReplay = await fetch(
        `${stack.api2Url}/api/v1/admin/users/${user.id}/credits`,
        {
          method: "POST",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
            "Idempotency-Key": idemKey,
          },
          body: JSON.stringify({ deltaCredits: 500, reason: "跨副本幂等测试" }),
        },
      );
      expect(adjReplay.status).toBe(200);
      expect(adjReplay.headers.get("x-idempotency-replayed")).toBe("true");
      expect(
        ((await adjReplay.json()) as { account: { balanceCredits: number } })
          .account.balanceCredits,
      ).toBe(10_500);

      // Same key with mismatched payload -> 409 IDEMPOTENCY_CONFLICT
      const adjConflict = await fetch(
        `${stack.api2Url}/api/v1/admin/users/${user.id}/credits`,
        {
          method: "POST",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
            "Idempotency-Key": idemKey,
          },
          body: JSON.stringify({ deltaCredits: 999, reason: "篡改载荷" }),
        },
      );
      expect(adjConflict.status).toBe(409);
      expect(await adjConflict.json()).toMatchObject({
        error: { code: "IDEMPOTENCY_CONFLICT" },
      });

      // 2. SSRF block on private/HTTP URLs + valid webhook config + RedisSlidingWindowRateLimiter 429
      for (const badUrl of [
        "http://127.0.0.1:8080/hook",
        "https://127.0.0.1/hook",
        "https://10.0.0.8/hook",
        "https://169.254.169.254/latest/meta-data",
      ]) {
        const ssrfRes = await fetch(`${stack.api1Url}/api/v1/settings/reminders`, {
          method: "PUT",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            enabled: true,
            channel: "generic_json",
            webhookUrl: badUrl,
          }),
        });
        expect(ssrfRes.status).toBe(400);
        expect(await ssrfRes.json()).toMatchObject({
          error: { code: "SSRF_BLOCKED" },
        });
      }

      // Configure valid HTTPS webhook (resolved via custom public-IP DNS + test receiver)
      const saveHookRes = await fetch(
        `${stack.api1Url}/api/v1/settings/reminders`,
        {
          method: "PUT",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            enabled: true,
            channel: "generic_json",
            withinDays: 3,
            remindHour: 0,
            timezone: "Asia/Shanghai",
            webhookUrl: "https://webhook.agentmeal.test/expiring",
            authSecret: "e2e-webhook-bearer-secret",
          }),
        },
      );
      expect(saveHookRes.status).toBe(200);

      // Rate limit test on /api/v1/settings/reminders/test across api-1 and api-2 (limit = 2)
      const rl1 = await fetch(
        `${stack.api1Url}/api/v1/settings/reminders/test`,
        { method: "POST", headers: { Cookie: userCookie } },
      );
      expect(rl1.status).toBe(200);
      const rl2 = await fetch(
        `${stack.api2Url}/api/v1/settings/reminders/test`,
        { method: "POST", headers: { Cookie: userCookie } },
      );
      expect(rl2.status).toBe(200);
      const rl3 = await fetch(
        `${stack.api1Url}/api/v1/settings/reminders/test`,
        { method: "POST", headers: { Cookie: userCookie } },
      );
      expect(rl3.status).toBe(429);
      expect(rl3.headers.get("retry-after")).toBeTruthy();
      expect(await rl3.json()).toMatchObject({
        error: { code: "RATE_LIMITED" },
      });

      // Clear test webhook count before testing Cron + Outbox scheduled delivery
      receivedWebhooks.length = 0;

      // 3. LLM Gateway primary 429/500 automatic fallback to backup + llm_usage_ledger recording
      const convRes = await fetch(`${stack.api1Url}/api/v1/conversations`, {
        method: "POST",
        headers: {
          Cookie: userCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "网关降级与异步压缩测试" }),
      });
      const { conversation } = (await convRes.json()) as {
        conversation: { id: string };
      };

      stack.mockLlm.injectFault("primary", {
        statusCode: 429,
        remainingCount: 1,
      });
      stack.mockLlm.queueResponse("backup", {
        textChunks: ["主节点限流，已自动切换备用模型完成回复。"],
        usage: { prompt_tokens: 150, completion_tokens: 60 },
      });

      const fbRes = await fetch(
        `${stack.api1Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "第一轮测试主备切换" }),
        },
      );
      expect(fbRes.status).toBe(200);
      const fbFrames = await new SseStreamReader(fbRes).readAll(15_000);
      const fbDone = fbFrames.find((f) => f.event === "done")?.data as {
        content: string;
      };
      expect(fbDone.content).toBe("主节点限流，已自动切换备用模型完成回复。");

      // Wait for worker-agent finally block to release conv:active before sending Turn 2
      await waitUntil(async () => {
        const convDetailRes = await fetch(
          `${stack.api2Url}/api/v1/conversations/${conversation.id}`,
          { headers: { Cookie: userCookie } },
        );
        const convDetail = (await convDetailRes.json()) as {
          activeRun: unknown;
        };
        return convDetail.activeRun === null;
      });

      // Also verify 500 fallback
      stack.mockLlm.injectFault("primary", {
        statusCode: 500,
        remainingCount: 1,
      });
      stack.mockLlm.queueResponse("backup", {
        textChunks: ["第二轮 500 故障自动降级回复。"],
        usage: { prompt_tokens: 160, completion_tokens: 50 },
      });
      // Also queue summarize response on backup/primary for compaction triggered on Turn 2 (4 messages >= triggerMessageCount 4)
      stack.mockLlm.queueResponse("backup", {
        json: {
          confirmedDecisions: ["使用备用模型推荐方案"],
          rejectedOptions: [],
          mentionedFacts: ["第一轮主节点 429", "第二轮主节点 500"],
          openQuestions: [],
        },
        usage: { prompt_tokens: 300, completion_tokens: 80 },
      });

      const fbRes2 = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "第二轮测试500降级并触发摘要压缩" }),
        },
      );
      expect(fbRes2.status).toBe(200);
      const fbFrames2 = await new SseStreamReader(fbRes2).readAll(15_000);
      expect(fbFrames2.some((f) => f.event === "done")).toBe(true);

      // Verify llm_usage_ledger recorded fallback_used = true for chat
      const chatLedger = await stack.pgPools.systemPool.query<{
        provider: string;
        fallback_used: boolean;
        credits_charged: string;
        status: string;
      }>(
        `SELECT provider, fallback_used, credits_charged, status
         FROM llm_usage_ledger
         WHERE user_id = $1 AND operation = 'chat'
         ORDER BY created_at ASC`,
        [user.id],
      );
      expect(chatLedger.rows.length).toBeGreaterThanOrEqual(2);
      expect(chatLedger.rows.every((r) => r.provider === "backup")).toBe(true);
      expect(chatLedger.rows.every((r) => r.fallback_used === true)).toBe(true);
      expect(
        chatLedger.rows.every((r) => Number(r.credits_charged) > 0),
      ).toBe(true);

      // 4. Wait for worker-async Outbox relay to execute context.compaction_requested
      await waitUntil(async () => {
        const res = await stack.pgPools.systemPool.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM context_summaries WHERE conversation_id = $1`,
          [conversation.id],
        );
        return Number(res.rows[0]?.cnt ?? 0) >= 1;
      }, 20_000);

      const outboxCompactionRows = await stack.pgPools.systemPool.query<{
        published_at: Date | null;
      }>(
        `SELECT published_at FROM outbox_events
         WHERE user_id = $1 AND event_type = 'context.compaction_requested'`,
        [user.id],
      );
      expect(outboxCompactionRows.rows.length).toBe(1);
      expect(outboxCompactionRows.rows[0]?.published_at).not.toBeNull();

      // Verify summarize recorded credits_charged = 0 in llm_usage_ledger
      const sumLedger = await stack.pgPools.systemPool.query<{
        operation: string;
        credits_charged: string;
        status: string;
      }>(
        `SELECT operation, credits_charged, status
         FROM llm_usage_ledger
         WHERE user_id = $1 AND operation = 'summarize'`,
        [user.id],
      );
      expect(sumLedger.rows.length).toBe(1);
      expect(sumLedger.rows[0]).toMatchObject({
        operation: "summarize",
        credits_charged: "0",
        status: "ok",
      });

      // Verify optimistic lock rejects stale compaction event
      const outboxRepo = new PgOutboxRepository(stack.txManager);
      await outboxRepo.append({
        id: `out_stale_${crypto.randomBytes(6).toString("hex")}`,
        aggregateType: "Conversation",
        aggregateId: conversation.id,
        eventType: "context.compaction_requested",
        userId: user.id,
        payload: {
          conversationId: conversation.id,
          expectedPreviousCoveredUntilMessageId: null,
        },
        createdAt: new Date().toISOString(),
      });
      await waitUntil(async () => {
        const res = await stack.pgPools.systemPool.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM outbox_events
           WHERE user_id = $1 AND event_type = 'context.compaction_requested' AND published_at IS NOT NULL`,
          [user.id],
        );
        return Number(res.rows[0]?.cnt ?? 0) === 2;
      }, 15_000);
      await new Promise((r) => setTimeout(r, 400));
      const summaryCountAfterStale = await stack.pgPools.systemPool.query<{
        cnt: string;
      }>(
        `SELECT COUNT(*) AS cnt FROM context_summaries WHERE conversation_id = $1`,
        [conversation.id],
      );
      expect(Number(summaryCountAfterStale.rows[0]?.cnt ?? 0)).toBe(1);

      // 5. Cron: reminders-sweep -> Outbox -> worker-async -> zero-duplicate webhook delivery + anti-reentrancy lock
      const tomorrowIso = new Date(
        Date.now() + 24 * 60 * 60 * 1000,
      ).toISOString();
      const expInvRes = await fetch(`${stack.api1Url}/api/v1/inventory`, {
        method: "POST",
        headers: {
          Cookie: userCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "临期鲜牛奶",
          category: "egg_dairy",
          quantity: 1,
          unit: "盒",
          location: "fridge",
          expiresAt: tomorrowIso,
        }),
      });
      expect(expInvRes.status).toBe(201);

      const cron = stack.createCron();

      // Anti-reentrancy Redis lock check
      const externalLock = new RedisDistributedLock(stack.redis);
      const held = await externalLock.acquire("cron:reminders-sweep", 10_000);
      expect(held).not.toBeNull();
      const skippedSweep = await cron.runRemindersSweep();
      expect(skippedSweep).toEqual({ skipped: true, enqueuedCount: 0 });
      await externalLock.release(held!);

      // Real reminders sweep
      const sweep1 = await cron.runRemindersSweep();
      expect(sweep1.skipped).toBe(false);
      expect(sweep1.enqueuedCount).toBeGreaterThanOrEqual(1);

      await waitUntil(() => receivedWebhooks.length === 1, 20_000);
      expect(receivedWebhooks[0]?.headers.authorization).toBe(
        "Bearer e2e-webhook-bearer-secret",
      );

      // Second sweep on the same day must NOT send a duplicate webhook
      const sweep2 = await cron.runRemindersSweep();
      expect(sweep2.skipped).toBe(false);
      await waitUntil(async () => {
        const res = await stack.pgPools.systemPool.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM outbox_events
           WHERE user_id = $1 AND event_type = 'reminder.expiring_due' AND published_at IS NULL`,
          [user.id],
        );
        return Number(res.rows[0]?.cnt ?? 0) === 0;
      }, 15_000);
      await new Promise((r) => setTimeout(r, 400));
      expect(receivedWebhooks).toHaveLength(1);

      // 6. Cron: cleanup-expired (expired session + expired pending_action)
      const pastIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
      const expiredSessId = `sess_exp_${crypto.randomBytes(6).toString("hex")}`;
      await stack.pgPools.systemPool.query(
        `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, revoked_at)
         VALUES ($1, $2, $3, $4, $4, NULL)`,
        [
          expiredSessId,
          user.id,
          crypto.randomBytes(32).toString("hex"),
          pastIso,
        ],
      );
      const expiredPaId = `pa_exp_${crypto.randomBytes(6).toString("hex")}`;
      await stack.pgPools.systemPool.query(
        `INSERT INTO pending_actions (id, user_id, conversation_id, action_type, status, title, payload_json, result_json, created_at, expires_at, decided_at)
         VALUES ($1, $2, $3, 'inventory_add', 'pending', '过期动作', '{}'::jsonb, NULL, $4, $4, NULL)`,
        [expiredPaId, user.id, conversation.id, pastIso],
      );

      const cleanupRes = await cron.runCleanupExpired();
      expect(cleanupRes.skipped).toBe(false);
      expect(cleanupRes.purgedSessions).toBeGreaterThanOrEqual(1);
      expect(cleanupRes.expiredPendingActions).toBeGreaterThanOrEqual(1);

      const paAfterCleanup = await stack.pgPools.systemPool.query<{
        status: string;
      }>(`SELECT status FROM pending_actions WHERE id = $1`, [expiredPaId]);
      expect(paAfterCleanup.rows[0]?.status).toBe("expired");

      // 7. Cron: cleanup-orphan-objects (24h MinIO grace window + stale receipt_jobs credit refund)
      const orphanPresign = await fetch(
        `${stack.api1Url}/api/v1/receipt-uploads/presign`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            files: [
              {
                filename: "orphan.png",
                contentType: "image/png",
                sizeBytes: createValidPngBytes().byteLength,
              },
            ],
          }),
        },
      );
      const orphanTarget = (
        (await orphanPresign.json()) as {
          targets: Array<{
            objectKey: string;
            uploadUrl: string;
            headers: Record<string, string>;
          }>;
        }
      ).targets[0]!;
      stack.trackObjectKey(orphanTarget.objectKey);

      await fetch(orphanTarget.uploadUrl, {
        method: "PUT",
        headers: orphanTarget.headers,
        body: Buffer.from(createValidPngBytes()),
      });
      expect((await stack.objectStorage.headObject(orphanTarget.objectKey)).exists).toBe(
        true,
      );

      // Within 24h grace window -> orphan object MUST be protected
      const orphanCurrent = await cron.runCleanupOrphanObjects();
      expect(orphanCurrent.skipped).toBe(false);
      expect(
        (await stack.objectStorage.headObject(orphanTarget.objectKey)).exists,
      ).toBe(true);

      // Create stale processing receipt_job + frozen credits
      const creditService = new CreditService(
        new PgCreditRepository(stack.txManager),
        new PgControlRepository(stack.txManager),
        { now: () => new Date() },
        { nextId: (p = "id") => `${p}_${crypto.randomBytes(6).toString("hex")}` },
        stack.txManager,
      );
      const staleJobId = `job_stale_${crypto.randomBytes(6).toString("hex")}`;
      const freezeRes = await creditService.freezeForVision(
        user.id,
        staleJobId,
      );
      const staleTimeIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const jobRepo = new PgReceiptJobRepository(stack.txManager);
      await jobRepo.create({
        id: staleJobId,
        userId: user.id,
        sourceType: "receipt_photo",
        objectKeys: [orphanTarget.objectKey],
        status: "processing",
        draftId: null,
        currentStage: "extract",
        currentOperator: "VlmExtractAndRepairOp",
        errorCode: null,
        errorMessage: null,
        creditReservationId: freezeRes.reservationId,
        createdAt: staleTimeIso,
        updatedAt: staleTimeIso,
        completedAt: null,
      });

      const creditsWithFrozen = (await (
        await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { account: { frozenCredits: number } };
      expect(creditsWithFrozen.account.frozenCredits).toBe(
        VISION_ESTIMATED_FREEZE_CREDITS,
      );

      // Run cleanup-orphan-objects with clock +25h -> deletes orphan MinIO object & fails/refunds stale receipt_job
      const futureCron = stack.createCron({
        clock: {
          now: () => new Date(Date.now() + 25 * 60 * 60 * 1000),
        },
        receiptJobStaleTimeoutMs: 60_000,
      });
      const orphanFuture = await futureCron.runCleanupOrphanObjects();
      expect(orphanFuture.skipped).toBe(false);
      expect(orphanFuture.timedOutJobs).toBeGreaterThanOrEqual(1);
      expect(orphanFuture.purgedOrphanObjects).toBeGreaterThanOrEqual(1);
      expect(
        (await stack.objectStorage.headObject(orphanTarget.objectKey)).exists,
      ).toBe(false);

      const staleJobAfter = await jobRepo.findById(staleJobId);
      expect(staleJobAfter?.status).toBe("failed");
      expect(staleJobAfter?.errorCode).toBe("MODEL_TIMEOUT");

      const creditsAfterCron = (await (
        await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { account: { frozenCredits: number } };
      expect(creditsAfterCron.account.frozenCredits).toBe(0);
    },
    60_000,
  );
});
