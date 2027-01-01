import { describe, expect, it } from "vitest";
import type {
  ConversationCancelSignal,
  ConversationCommandEvent,
  IntakeDraft,
  ReceiptJobPayload,
  SequencedConversationEvent,
} from "@agent-meal/protocol";
import { StoredWebhookGateway } from "@agent-meal/adapters";
import {
  createServerApp,
  parseActiveConvValue,
} from "../src/index.js";
import { createInMemoryServerDeps, SAMPLE_JPEG_BYTES } from "./helpers.js";

function extractCookie(setCookie: string | null): string {
  if (!setCookie) return "";
  return setCookie.split(";")[0] ?? "";
}

describe("apps/server stateless Core API routes", () => {
  it("handles declarative admin seed, self-service registration, registrationEnabled switch, credits, and idempotency", async () => {
    const infra = createInMemoryServerDeps({
      seedAdmin: { username: "admin_one", password: "Password123!" },
    });
    const ctx = createServerApp(infra.options);

    try {
      await ctx.ready;

      const statusRes = await ctx.app.request("/api/v1/auth/status");
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({
        authenticated: false,
        registrationEnabled: true,
        emailVerificationRequired: false,
        user: null,
      });

      const loginRes = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin_one", password: "Password123!" }),
      });
      expect(loginRes.status).toBe(200);
      const adminCookie = extractCookie(loginRes.headers.get("set-cookie"));
      const loginJson = (await loginRes.json()) as {
        user: { id: string; role: string };
      };
      expect(loginJson.user.role).toBe("admin");

      const creditsRes = await ctx.app.request("/api/v1/credits", {
        headers: { Cookie: adminCookie },
      });
      expect(creditsRes.status).toBe(200);
      const creditsJson = (await creditsRes.json()) as {
        account: { balanceCredits: number; frozenCredits: number };
        recentLedger: Array<{ type: string; amountCredits: number }>;
      };
      expect(creditsJson.account.balanceCredits).toBe(10_000);
      expect(creditsJson.recentLedger[0]?.type).toBe("initial_grant");

      const overviewRes = await ctx.app.request("/api/v1/admin/overview", {
        headers: { Cookie: adminCookie },
      });
      expect(overviewRes.status).toBe(200);
      const overviewJson = (await overviewRes.json()) as {
        overview: { llmGatewayConfigured: boolean; totalUsers: number };
      };
      expect(overviewJson.overview.llmGatewayConfigured).toBe(true);
      expect(overviewJson.overview.totalUsers).toBe(1);

      infra.gatewayReady = false;
      const overviewDownRes = await ctx.app.request("/api/v1/admin/overview", {
        headers: { Cookie: adminCookie },
      });
      expect(overviewDownRes.status).toBe(200);
      expect(
        ((await overviewDownRes.json()) as { overview: { llmGatewayConfigured: boolean } })
          .overview.llmGatewayConfigured,
      ).toBe(false);

      // Self-service register regular user directly (no invite code)
      const regRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "alice_user",
          password: "Password123!",
        }),
      });
      expect(regRes.status).toBe(201);
      const regJson = (await regRes.json()) as { user: { id: string } };

      // Admin adjust credits with Idempotency-Key replay & conflict check
      const idemKey = "adj-credits-001";
      const adj1 = await ctx.app.request(
        `/api/v1/admin/users/${regJson.user.id}/credits`,
        {
          method: "POST",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
            "Idempotency-Key": idemKey,
          },
          body: JSON.stringify({ deltaCredits: 500, reason: "测试充值" }),
        },
      );
      expect(adj1.status).toBe(200);
      const adj1Body = (await adj1.json()) as {
        account: { balanceCredits: number };
      };
      expect(adj1Body.account.balanceCredits).toBe(10_500);

      // Same Idempotency-Key + same payload -> replay without double-crediting
      const adjReplay = await ctx.app.request(
        `/api/v1/admin/users/${regJson.user.id}/credits`,
        {
          method: "POST",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
            "Idempotency-Key": idemKey,
          },
          body: JSON.stringify({ deltaCredits: 500, reason: "测试充值" }),
        },
      );
      expect(adjReplay.status).toBe(200);
      expect(adjReplay.headers.get("x-idempotency-replayed")).toBe("true");
      const adjReplayBody = (await adjReplay.json()) as {
        account: { balanceCredits: number };
      };
      expect(adjReplayBody.account.balanceCredits).toBe(10_500);

      // Same Idempotency-Key + different payload -> 409 IDEMPOTENCY_CONFLICT
      const adjConflict = await ctx.app.request(
        `/api/v1/admin/users/${regJson.user.id}/credits`,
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
    } finally {
      await ctx.close();
    }

    // Verify AUTH_REGISTRATION_ENABLED=false rejects registration with 403
    const closedInfra = createInMemoryServerDeps({
      registrationEnabled: false,
      defaultInitialCredits: 0,
    });
    const closedCtx = createServerApp(closedInfra.options);
    try {
      await closedCtx.ready;
      const closedStatus = await closedCtx.app.request("/api/v1/auth/status");
      expect(await closedStatus.json()).toEqual({
        authenticated: false,
        registrationEnabled: false,
        emailVerificationRequired: false,
        user: null,
      });
      const blockedReg = await closedCtx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "blocked_u", password: "Password123!" }),
      });
      expect(blockedReg.status).toBe(403);
      expect(await blockedReg.json()).toMatchObject({
        error: { code: "FORBIDDEN" },
      });
    } finally {
      await closedCtx.close();
    }
  });

  it("supports presigned uploads, async receipt jobs, Kafka rollback refund, and SSE streaming", async () => {
    const infra = createInMemoryServerDeps();
    const ctx = createServerApp(infra.options);

    try {
      await ctx.ready;
      const regRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "user_rcpt", password: "Password123!" }),
      });
      expect(regRes.status).toBe(201);
      const cookie = extractCookie(regRes.headers.get("set-cookie"));
      const { user } = (await regRes.json()) as { user: { id: string } };

      const presignRes = await ctx.app.request("/api/v1/receipt-uploads/presign", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          files: [
            {
              filename: "receipt.jpg",
              contentType: "image/jpeg",
              sizeBytes: SAMPLE_JPEG_BYTES.byteLength,
            },
          ],
          sourceType: "receipt_photo",
        }),
      });
      expect(presignRes.status).toBe(200);
      const { targets } = (await presignRes.json()) as {
        targets: Array<{ objectKey: string; uploadUrl: string; method: string }>;
      };
      expect(targets).toHaveLength(1);
      const objectKey = targets[0]!.objectKey;
      expect(objectKey).toMatch(
        new RegExp(`^receipts/${user.id}/[0-9]{4}-[0-9]{2}/[a-zA-Z0-9_-]+\\.jpg$`),
      );

      // Reject path traversal & wrong-tenant object keys
      const traversalRes = await ctx.app.request("/api/v1/receipt-jobs", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          objectKeys: [`receipts/${user.id}/../secret.jpg`],
        }),
      });
      expect(traversalRes.status).toBe(403);
      expect(await traversalRes.json()).toMatchObject({
        error: { code: "PATH_TRAVERSAL_BLOCKED" },
      });

      const wrongTenantRes = await ctx.app.request("/api/v1/receipt-jobs", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          objectKeys: [
            "receipts/usr_0000000000000000/2026-12/test.jpg",
          ],
        }),
      });
      expect(wrongTenantRes.status).toBe(403);

      // Simulate client upload to MinIO
      infra.objects.set(objectKey, {
        bytes: SAMPLE_JPEG_BYTES,
        contentType: "image/jpeg",
        lastModifiedAt: new Date(),
      });

      // Simulate Kafka publish failure -> marks job failed and refunds frozen credits
      infra.failNextKafkaPublish = true;
      const failJobRes = await ctx.app.request("/api/v1/receipt-jobs", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ objectKeys: [objectKey] }),
      });
      expect(failJobRes.status).toBe(503);
      const creditsAfterFail = (await (
        await ctx.app.request("/api/v1/credits", { headers: { Cookie: cookie } })
      ).json()) as { account: { frozenCredits: number } };
      expect(creditsAfterFail.account.frozenCredits).toBe(0);

      // Successful receipt job submission (202 Accepted)
      const jobRes = await ctx.app.request("/api/v1/receipt-jobs", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "Idempotency-Key": "job-submit-1",
        },
        body: JSON.stringify({
          objectKeys: [objectKey],
          sourceType: "receipt_photo",
        }),
      });
      expect(jobRes.status).toBe(202);
      const jobBody = (await jobRes.json()) as {
        jobId: string;
        status: string;
        job: { id: string };
      };
      expect(jobBody.status).toBe("queued");

      const kafkaMsg = infra.publishedKafka.find(
        (m) => m.topic === "receipt.jobs",
      );
      expect(kafkaMsg).toBeDefined();
      expect((kafkaMsg?.payload as ReceiptJobPayload).jobId).toBe(
        jobBody.jobId,
      );

      // Completed receipt job emits job_completed immediately via SSE
      const draft: IntakeDraft = {
        id: "draft_done_1",
        receiptImageId: "img_1",
        status: "pending_review",
        duplicateOfDraftId: null,
        purchasedAt: null,
        errorSummary: null,
        items: [],
        cacheHit: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        confirmedAt: null,
      };
      infra.seedIntakeDraft(user.id, draft);
      infra.setReceiptJobDirect({
        id: jobBody.jobId,
        userId: user.id,
        sourceType: "receipt_photo",
        objectKeys: [objectKey],
        status: "succeeded",
        draftId: draft.id,
        currentStage: "post_process",
        currentOperator: "DraftAllergenFlagOp",
        errorCode: null,
        errorMessage: null,
        creditReservationId: "res_1",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      });

      const sseRes = await ctx.app.request(
        `/api/v1/receipt-jobs/${jobBody.jobId}/stream`,
        { headers: { Cookie: cookie } },
      );
      expect(sseRes.status).toBe(200);
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: job_completed");
      expect(sseText).toContain('"cacheHit":true');
    } finally {
      await ctx.close();
    }
  });

  it("handles stateless conversation command dispatch, afterSeq SSE replay, cancel, and admin user disable", async () => {
    const infra = createInMemoryServerDeps({
      seedAdmin: { username: "admin_chat", password: "Password123!" },
    });
    const ctx = createServerApp(infra.options);

    try {
      await ctx.ready;
      const loginRes = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin_chat", password: "Password123!" }),
      });
      const adminCookie = extractCookie(loginRes.headers.get("set-cookie"));

      const regRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "bob_user",
          password: "Password123!",
        }),
      });
      expect(regRes.status).toBe(201);
      const userCookie = extractCookie(regRes.headers.get("set-cookie"));
      const { user } = (await regRes.json()) as { user: { id: string } };

      const convRes = await ctx.app.request("/api/v1/conversations", {
        method: "POST",
        headers: { Cookie: userCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "今晚吃什么" }),
      });
      expect(convRes.status).toBe(201);
      const { conversation, workingContext } = (await convRes.json()) as {
        conversation: { id: string };
        workingContext: SequencedConversationEvent["event"] extends never
          ? never
          : unknown;
      };

      // Idle conversation stream returns 204
      const idleStream = await ctx.app.request(
        `/api/v1/conversations/${conversation.id}/stream`,
        { headers: { Cookie: userCookie } },
      );
      expect(idleStream.status).toBe(204);

      // Simulate active run in Redis + ordered run:events:<runId>
      const runId = "run_test_123";
      infra.kvStore.set(`conv:active:${user.id}:${conversation.id}`, runId);
      infra.setStore.set(`user:active_runs:${user.id}`, new Set([runId]));
      infra.kvStore.set(
        `run:meta:${runId}`,
        JSON.stringify({
          runId,
          userId: user.id,
          conversationId: conversation.id,
          status: "running",
          startedAt: new Date().toISOString(),
        }),
      );

      const ev1: SequencedConversationEvent = {
        runId,
        traceId: "trc_1",
        userId: user.id,
        conversationId: conversation.id,
        seq: 1,
        event: { type: "text_delta", delta: "你好" },
        timestamp: new Date().toISOString(),
      };
      const ev2: SequencedConversationEvent = {
        runId,
        traceId: "trc_1",
        userId: user.id,
        conversationId: conversation.id,
        seq: 2,
        event: { type: "text_delta", delta: "世界" },
        timestamp: new Date().toISOString(),
      };
      const ev3: SequencedConversationEvent = {
        runId,
        traceId: "trc_1",
        userId: user.id,
        conversationId: conversation.id,
        seq: 3,
        event: {
          type: "done",
          conversationId: conversation.id,
          assistantMessageId: "msg_1",
          content: "你好世界",
          pendingActions: [],
          workingContext: workingContext as never,
        },
        timestamp: new Date().toISOString(),
      };
      infra.runEvents.set(runId, [
        JSON.stringify(ev1),
        JSON.stringify(ev2),
        JSON.stringify(ev3),
      ]);

      // Replay with afterSeq=1 -> should receive only seq 2 and 3
      const replayRes = await ctx.app.request(
        `/api/v1/conversations/${conversation.id}/stream?afterSeq=1`,
        { headers: { Cookie: userCookie } },
      );
      expect(replayRes.status).toBe(200);
      const replayText = await replayRes.text();
      expect(replayText).not.toContain("id: 1\n");
      expect(replayText).toContain("id: 2\n");
      expect(replayText).toContain("id: 3\n");
      expect(replayText).toContain("event: done");

      // Replay after terminal seq=3 -> 204
      const replayDone = await ctx.app.request(
        `/api/v1/conversations/${conversation.id}/stream?afterSeq=3`,
        { headers: { Cookie: userCookie } },
      );
      expect(replayDone.status).toBe(204);

      // Concurrent busy run returns 409 CONVERSATION_BUSY
      const runId2 = "run_test_running";
      infra.kvStore.set(`conv:active:${user.id}:${conversation.id}`, runId2);
      infra.setStore.set(`user:active_runs:${user.id}`, new Set([runId2]));
      infra.kvStore.set(
        `run:meta:${runId2}`,
        JSON.stringify({
          runId: runId2,
          userId: user.id,
          conversationId: conversation.id,
          status: "running",
          startedAt: new Date().toISOString(),
        }),
      );
      infra.runEvents.set(runId2, [
        JSON.stringify({ ...ev1, runId: runId2 }),
      ]);

      const listRes = await ctx.app.request("/api/v1/conversations", {
        headers: { Cookie: userCookie },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        activeConversationIds: string[];
      };
      expect(listJson.activeConversationIds).toEqual([conversation.id]);

      const busyRes = await ctx.app.request(
        `/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: { Cookie: userCookie, "Content-Type": "application/json" },
          body: JSON.stringify({ content: "再发一条" }),
        },
      );
      expect(busyRes.status).toBe(409);
      expect(await busyRes.json()).toMatchObject({
        error: { code: "CONVERSATION_BUSY" },
      });

      // Cancel run sets run:cancel:<runId> and publishes ConversationCancelSignal
      const cancelRes = await ctx.app.request(
        `/api/v1/conversations/${conversation.id}/cancel`,
        {
          method: "POST",
          headers: { Cookie: userCookie },
        },
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({
        cancelled: true,
        conversationId: conversation.id,
      });
      expect(infra.kvStore.get(`run:cancel:${runId2}`)).toBe("1");
      const cancelSignal = infra.publishedPubSub.find(
        (p) => p.channel === `conv:cancel:${conversation.id}`,
      );
      expect(cancelSignal).toBeDefined();
      expect(
        (JSON.parse(cancelSignal!.message) as ConversationCancelSignal).runId,
      ).toBe(runId2);

      // Admin disables user -> revokes sessions and cancels active runs
      const disableRes = await ctx.app.request(
        `/api/v1/admin/users/${user.id}`,
        {
          method: "PATCH",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ status: "disabled" }),
        },
      );
      expect(disableRes.status).toBe(200);
      expect(
        infra.publishedPubSub.some(
          (p) => p.channel === "secrets:webhook:invalidate",
        ),
      ).toBe(false);

      // Disabled user session is immediately rejected (401)
      const disabledCall = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: userCookie },
      });
      expect(disabledCall.status).toBe(401);

      // /readyz reflects dependency failures (503) and shutdown drain (503)
      infra.kafkaHealthy = false;
      const unhealthyReadyz = await ctx.app.request("/readyz");
      expect(unhealthyReadyz.status).toBe(503);
      expect(await unhealthyReadyz.json()).toMatchObject({
        ok: false,
        checks: { kafka: "error" },
      });
      infra.kafkaHealthy = true;

      await ctx.beginShutdown(200);
      const drainingReadyz = await ctx.app.request("/readyz");
      expect(drainingReadyz.status).toBe(503);
    } finally {
      await ctx.close();
    }
  });

  it("dispatches ConversationCommandEvent to Kafka on POST /messages and rolls back on publish failure", async () => {
    const infra = createInMemoryServerDeps();
    const ctx = createServerApp(infra.options);

    try {
      await ctx.ready;
      const regRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "user_msg", password: "Password123!" }),
      });
      expect(regRes.status).toBe(201);
      const cookie = extractCookie(regRes.headers.get("set-cookie"));
      const { user } = (await regRes.json()) as { user: { id: string } };

      const convRes = await ctx.app.request("/api/v1/conversations", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Kafka 测试" }),
      });
      const { conversation, workingContext } = (await convRes.json()) as {
        conversation: { id: string };
        workingContext: unknown;
      };

      // Kafka failure cleans up conv:active, user:active_runs, and refunds credits
      infra.failNextKafkaPublish = true;
      const failMsgRes = await ctx.app.request(
        `/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ content: "你好" }),
        },
      );
      expect(failMsgRes.status).toBe(503);
      expect(
        infra.kvStore.has(`conv:active:${user.id}:${conversation.id}`),
      ).toBe(false);
      expect(
        infra.setStore.get(`user:active_runs:${user.id}`)?.size ?? 0,
      ).toBe(0);
      const creditsRes = await ctx.app.request("/api/v1/credits", {
        headers: { Cookie: cookie },
      });
      expect(
        ((await creditsRes.json()) as { account: { frozenCredits: number } })
          .account.frozenCredits,
      ).toBe(0);

      // Successful publish + simulated worker SSE terminal event
      let runIdCaptured = "";
      const origPublish = infra.options.eventBus!.publish.bind(
        infra.options.eventBus,
      );
      infra.options.eventBus!.publish = async (topic, key, payload, headers) => {
        await origPublish(topic, key, payload, headers);
        if (topic === "conversation.commands") {
          const cmd = payload as ConversationCommandEvent;
          runIdCaptured = cmd.runId;
          setTimeout(() => {
            void infra.appendRunEventAndPublish(
              cmd.runId,
              JSON.stringify({
                runId: cmd.runId,
                traceId: cmd.traceId,
                userId: cmd.userId,
                conversationId: cmd.conversationId,
                seq: 1,
                event: {
                  type: "done",
                  conversationId: cmd.conversationId,
                  assistantMessageId: "msg_ok",
                  content: "完成",
                  pendingActions: [],
                  workingContext: workingContext as never,
                },
                timestamp: new Date().toISOString(),
              } satisfies SequencedConversationEvent),
            );
          }, 15);
        }
      };

      const okRes = await ctx.app.request(
        `/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ content: "今天做什么菜" }),
        },
      );
      expect(okRes.status).toBe(200);
      const okSse = await okRes.text();
      expect(runIdCaptured).toBeTruthy();
      expect(okSse).toContain("id: 1\n");
      expect(okSse).toContain("event: done");
      // Keep StoredWebhookGateway imported and verified as available
      expect(typeof StoredWebhookGateway).toBe("function");
    } finally {
      await ctx.close();
    }
  });

  it("enforces presign storage limit (413), active run concurrency limit (429) with stale run pruning, and legacy route removal", async () => {
    const infra = createInMemoryServerDeps({
      maxUserReceiptBytes: 100,
      maxConcurrentRunsPerUser: 2,
    });
    const ctx = createServerApp(infra.options);

    try {
      await ctx.ready;
      const regRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "user_lim", password: "Password123!" }),
      });
      expect(regRes.status).toBe(201);
      const cookie = extractCookie(regRes.headers.get("set-cookie"));
      const { user } = (await regRes.json()) as { user: { id: string } };

      // Exceeds maxUserReceiptBytes (100)
      const overRes = await ctx.app.request("/api/v1/receipt-uploads/presign", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          files: [
            {
              filename: "big.jpg",
              contentType: "image/jpeg",
              sizeBytes: 101,
            },
          ],
        }),
      });
      expect(overRes.status).toBe(413);
      expect(await overRes.json()).toMatchObject({
        error: { code: "PAYLOAD_TOO_LARGE" },
      });

      // Legacy routes removed
      for (const legacy of [
        { method: "POST", path: "/api/v1/auth/bootstrap" },
        { method: "GET", path: "/api/v1/admin/invites" },
        { method: "POST", path: "/api/v1/admin/invites" },
        { method: "POST", path: "/api/v1/intake-drafts/from-image" },
        { method: "GET", path: "/api/v1/admin/settings/shared-provider" },
        { method: "GET", path: "/api/v1/settings/provider" },
      ]) {
        const res = await ctx.app.request(legacy.path, {
          method: legacy.method,
          headers: { Cookie: cookie },
        });
        expect(res.status).toBe(404);
      }

      // 2 active runs + 1 stale run -> stale run pruned, 2 active -> 3rd returns 429
      const c1 = (await (
        await ctx.app.request("/api/v1/conversations", {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "c1" }),
        })
      ).json()) as { conversation: { id: string } };
      const c2 = (await (
        await ctx.app.request("/api/v1/conversations", {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "c2" }),
        })
      ).json()) as { conversation: { id: string } };
      const c3 = (await (
        await ctx.app.request("/api/v1/conversations", {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "c3" }),
        })
      ).json()) as { conversation: { id: string } };

      infra.kvStore.set(`conv:active:${user.id}:${c1.conversation.id}`, "run_a");
      infra.kvStore.set(`conv:active:${user.id}:${c2.conversation.id}`, "run_b");
      infra.setStore.set(
        `user:active_runs:${user.id}`,
        new Set(["run_a", "run_b", "run_stale_expired"]),
      );

      const limitRes = await ctx.app.request(
        `/api/v1/conversations/${c3.conversation.id}/messages`,
        {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ content: "hello" }),
        },
      );
      expect(limitRes.status).toBe(429);
      expect(await limitRes.json()).toMatchObject({
        error: { code: "RATE_LIMITED" },
      });
      // Stale run was pruned from user:active_runs:<userId>
      expect(
        infra.setStore.get(`user:active_runs:${user.id}`)?.has("run_stale_expired"),
      ).toBe(false);

      // Defensive normalization of legacy/new terminal statuses in conv:active JSON
      expect(
        parseActiveConvValue(JSON.stringify({ runId: "r1", status: "completed" })),
      ).toEqual({ runId: "r1", status: "done", startedAt: undefined });
      expect(
        parseActiveConvValue(JSON.stringify({ runId: "r2", status: "failed" })),
      ).toEqual({ runId: "r2", status: "error", startedAt: undefined });
      expect(
        parseActiveConvValue(JSON.stringify({ runId: "r3", status: "done" })),
      ).toEqual({ runId: "r3", status: "done", startedAt: undefined });
      expect(
        parseActiveConvValue(JSON.stringify({ runId: "r4", status: "cancelled" })),
      ).toEqual({ runId: "r4", status: "cancelled", startedAt: undefined });
    } finally {
      await ctx.close();
    }
  });

  it("caches active sessions in SessionCache, evicts immediately on logout/disable, and fails safe to PG on cache error", async () => {
    const infra = createInMemoryServerDeps({
      seedAdmin: { username: "admin", password: "AdminPassword123!" },
    });
    const ctx = createServerApp(infra.options);

    try {
      const adminLogin = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "admin",
          password: "AdminPassword123!",
        }),
      });
      const adminCookie = extractCookie(adminLogin.headers.get("set-cookie"));

      const regRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "cacheuser",
          password: "UserPassword123!",
        }),
      });
      const { user } = (await regRes.json()) as { user: { id: string } };
      const sessionCookie1 = extractCookie(regRes.headers.get("set-cookie"));

      // Login a second device for the same user
      const login2 = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "cacheuser",
          password: "UserPassword123!",
        }),
      });
      const sessionCookie2 = extractCookie(login2.headers.get("set-cookie"));

      // First authenticated call misses cache -> hits PG once and populates cache
      infra.sessionDbLookups = 0;
      const firstCall = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: sessionCookie1 },
      });
      expect(firstCall.status).toBe(200);
      expect(infra.sessionDbLookups).toBe(1);
      expect(infra.sessionCacheEntries.size).toBe(1);

      // Second authenticated call hits SessionCache -> 0 additional PG lookups
      const secondCall = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: sessionCookie1 },
      });
      expect(secondCall.status).toBe(200);
      expect(infra.sessionDbLookups).toBe(1);

      // Populate cache for second device as well
      const device2Call = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: sessionCookie2 },
      });
      expect(device2Call.status).toBe(200);
      expect(infra.sessionCacheEntries.size).toBe(2);

      // Redis cache failure falls back safely to PostgreSQL without failing auth
      infra.failSessionCache = true;
      const lookupsBeforeError = infra.sessionDbLookups;
      const fallbackCall = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: sessionCookie1 },
      });
      expect(fallbackCall.status).toBe(200);
      expect(infra.sessionDbLookups).toBe(lookupsBeforeError + 1);
      infra.failSessionCache = false;

      // Logout immediately evicts session 1 from cache -> 401
      const logoutRes = await ctx.app.request("/api/v1/auth/logout", {
        method: "POST",
        headers: { Cookie: sessionCookie1 },
      });
      expect(logoutRes.status).toBe(200);
      const afterLogout = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: sessionCookie1 },
      });
      expect(afterLogout.status).toBe(401);

      // Session 2 is still cached and valid until admin disables user
      const device2StillValid = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: sessionCookie2 },
      });
      expect(device2StillValid.status).toBe(200);

      // Admin disables user -> immediately evicts all cached sessions for user
      const disableRes = await ctx.app.request(
        `/api/v1/admin/users/${user.id}`,
        {
          method: "PATCH",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ status: "disabled" }),
        },
      );
      expect(disableRes.status).toBe(200);
      const afterDisable = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: sessionCookie2 },
      });
      expect(afterDisable.status).toBe(401);
    } finally {
      await ctx.close();
    }
  });

  it("enforces registration email OTP flow, fail-closed 503 without sender, cooldown, email login, and admin email visibility", async () => {
    // 1. Fail-closed when emailVerificationRequired=true and no emailSender configured
    const unconfiguredInfra = createInMemoryServerDeps({
      emailVerificationRequired: true,
      emailSender: undefined,
    });
    const unconfiguredCtx = createServerApp(unconfiguredInfra.options);
    try {
      await unconfiguredCtx.ready;
      const statusRes = await unconfiguredCtx.app.request("/api/v1/auth/status");
      expect(await statusRes.json()).toEqual({
        authenticated: false,
        registrationEnabled: true,
        emailVerificationRequired: true,
        user: null,
      });

      const sendFailClosed = await unconfiguredCtx.app.request(
        "/api/v1/auth/register/email-code",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "failclosed@example.com" }),
        },
      );
      expect(sendFailClosed.status).toBe(503);
      expect(await sendFailClosed.json()).toMatchObject({
        error: { code: "SERVICE_UNAVAILABLE" },
      });

      const regFailClosed = await unconfiguredCtx.app.request(
        "/api/v1/auth/register",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: "failclosed_u",
            email: "failclosed@example.com",
            verificationCode: "123456",
            password: "Password123!",
          }),
        },
      );
      expect(regFailClosed.status).toBe(503);
    } finally {
      await unconfiguredCtx.close();
    }

    // 2. Full OTP registration + email login + admin visibility
    const infra = createInMemoryServerDeps({
      emailVerificationRequired: true,
      seedAdmin: { username: "ops_admin", password: "AdminPassword123!" },
    });
    const ctx = createServerApp(infra.options);

    try {
      await ctx.ready;

      // Register without email/code rejected (400)
      const missingEmailReg = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "no_email_user",
          password: "Password123!",
        }),
      });
      expect(missingEmailReg.status).toBe(400);

      // Delivery failure returns 503 EMAIL_DELIVERY_FAILED and rolls back cooldown
      infra.failNextEmailSend = true;
      const failedSend = await ctx.app.request(
        "/api/v1/auth/register/email-code",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "Carol@Example.COM" }),
        },
      );
      expect(failedSend.status).toBe(503);
      expect(await failedSend.json()).toMatchObject({
        error: { code: "EMAIL_DELIVERY_FAILED" },
      });

      // Immediate retry succeeds
      const okSend = await ctx.app.request(
        "/api/v1/auth/register/email-code",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "Carol@Example.COM" }),
        },
      );
      expect(okSend.status).toBe(200);
      expect(await okSend.json()).toMatchObject({
        sent: true,
        expiresInSeconds: 600,
        cooldownSeconds: 60,
      });
      expect(infra.sentEmails).toHaveLength(1);
      const otpMatch = infra.sentEmails[0]!.text.match(/\b(\d{6})\b/);
      expect(otpMatch).not.toBeNull();
      const otp = otpMatch![1]!;

      // Resend during cooldown returns 429
      const cooldownRes = await ctx.app.request(
        "/api/v1/auth/register/email-code",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "carol@example.com" }),
        },
      );
      expect(cooldownRes.status).toBe(429);

      // Wrong OTP returns 400 EMAIL_VERIFICATION_INVALID
      const wrongOtp = otp === "000000" ? "111111" : "000000";
      const badCodeRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "carol_user",
          email: "carol@example.com",
          verificationCode: wrongOtp,
          password: "CarolPassword123!",
        }),
      });
      expect(badCodeRes.status).toBe(400);
      expect(await badCodeRes.json()).toMatchObject({
        error: { code: "EMAIL_VERIFICATION_INVALID" },
      });

      // Correct OTP registers and sets session cookie
      const regRes = await ctx.app.request("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "carol_user",
          email: "CAROL@example.com",
          verificationCode: otp,
          password: "CarolPassword123!",
        }),
      });
      expect(regRes.status).toBe(201);
      const regJson = (await regRes.json()) as {
        authenticated: boolean;
        emailVerificationRequired: boolean;
        user: { username: string; email: string | null; emailVerifiedAt: string | null };
      };
      expect(regJson.authenticated).toBe(true);
      expect(regJson.emailVerificationRequired).toBe(true);
      expect(regJson.user.email).toBe("carol@example.com");
      expect(regJson.user.emailVerifiedAt).toBeTruthy();

      // Login using email (case-insensitive) + password works
      const emailLoginRes = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "Carol@Example.com",
          password: "CarolPassword123!",
        }),
      });
      expect(emailLoginRes.status).toBe(200);
      expect(
        ((await emailLoginRes.json()) as { user: { username: string } }).user
          .username,
      ).toBe("carol_user");

      // Admin sees verified email in /api/v1/admin/users
      const adminLogin = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "ops_admin",
          password: "AdminPassword123!",
        }),
      });
      const adminCookie = extractCookie(adminLogin.headers.get("set-cookie"));
      const usersRes = await ctx.app.request("/api/v1/admin/users", {
        headers: { Cookie: adminCookie },
      });
      expect(usersRes.status).toBe(200);
      const usersJson = (await usersRes.json()) as {
        users: Array<{ username: string; email: string | null }>;
      };
      const carolRow = usersJson.users.find((u) => u.username === "carol_user");
      expect(carolRow?.email).toBe("carol@example.com");
    } finally {
      await ctx.close();
    }
  });
});
