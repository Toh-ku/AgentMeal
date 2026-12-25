import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IntakeDraft, ReceiptJobProgressEvent } from "@agent-meal/protocol";
import {
  SseStreamReader,
  createValidPngBytes,
  extractCookie,
  startDistributedStack,
  waitUntil,
  type DistributedStack,
} from "../helpers/distributed-stack.js";

describe("Distributed E2E: Presigned MinIO Upload, Async Receipt Worker, RLS Isolation & Credits", () => {
  let stack: DistributedStack;

  beforeAll(async () => {
    stack = await startDistributedStack({
      defaultInitialCredits: 10_000,
    });
  }, 60_000);

  afterAll(async () => {
    await stack?.cleanup();
  }, 30_000);

  it(
    "E2E-DIST-PRESIGN-UPLOAD + E2E-DIST-RLS-ISOLATION: enforces tenant RLS, presigned Nginx /s3/ PUT, live operator SSE, confirm & shopping reconciliation, spoofed magic-byte refund, cache-hit refund, and 402 credit exhaustion",
    async () => {
      const suffix = stack.stackId;

      // 1. Bootstrap admin + register User A & User B
      const bootRes = await fetch(`${stack.api1Url}/api/v1/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: `e2e_dist_r_adm_${suffix}`,
          password: "AdminPassword123!",
        }),
      });
      expect(bootRes.status).toBe(201);
      const adminCookie = extractCookie(bootRes);
      const bootJson = (await bootRes.json()) as { user: { id: string } };
      stack.trackUserId(bootJson.user.id);

      const inviteRes = await fetch(`${stack.api1Url}/api/v1/admin/invites`, {
        method: "POST",
        headers: {
          Cookie: adminCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxUses: 5 }),
      });
      expect(inviteRes.status).toBe(201);
      const { invite } = (await inviteRes.json()) as {
        invite: { code: string };
      };

      const regARes = await fetch(`${stack.api1Url}/api/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: `e2e_dist_user_a_${suffix}`,
          password: "UserAPassword123!",
          inviteCode: invite.code,
        }),
      });
      expect(regARes.status).toBe(201);
      const cookieA = extractCookie(regARes);
      const userA = ((await regARes.json()) as { user: { id: string } }).user;
      stack.trackUserId(userA.id);

      const regBRes = await fetch(`${stack.api2Url}/api/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: `e2e_dist_user_b_${suffix}`,
          password: "UserBPassword123!",
          inviteCode: invite.code,
        }),
      });
      expect(regBRes.status).toBe(201);
      const cookieB = extractCookie(regBRes);
      const userB = ((await regBRes.json()) as { user: { id: string } }).user;
      stack.trackUserId(userB.id);

      // Seed User A shopping list item "西红柿" for auto-reconciliation on draft confirm
      const shopRes = await fetch(`${stack.api1Url}/api/v1/shopping-list`, {
        method: "POST",
        headers: {
          Cookie: cookieA,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "番茄",
          category: "vegetable",
          quantity: 500,
          unit: "g",
        }),
      });
      expect(shopRes.status).toBe(201);
      const { item: shopTomato } = (await shopRes.json()) as {
        item: { id: string; status: string };
      };
      expect(shopTomato.status).toBe("pending");

      // 2. Presign -> Direct HTTP PUT to Nginx /s3/ -> Submit receipt job (202) -> Stream live SSE
      const validPng = createValidPngBytes(128, 128);
      const presignRes = await fetch(
        `${stack.api1Url}/api/v1/receipt-uploads/presign`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            files: [
              {
                filename: "supermarket.png",
                contentType: "image/png",
                sizeBytes: validPng.byteLength,
              },
            ],
            sourceType: "receipt_photo",
          }),
        },
      );
      expect(presignRes.status).toBe(200);
      const { targets } = (await presignRes.json()) as {
        targets: Array<{
          objectKey: string;
          uploadUrl: string;
          method: "PUT";
          headers: Record<string, string>;
        }>;
      };
      expect(targets).toHaveLength(1);
      const target1 = targets[0]!;
      stack.trackObjectKey(target1.objectKey);
      expect(target1.uploadUrl).toContain("/s3/");
      expect(target1.headers).toEqual({ "Content-Type": "image/png" });

      // Direct PUT to Nginx /s3/ (zero binary bytes sent through Core API)
      const putRes = await fetch(target1.uploadUrl, {
        method: "PUT",
        headers: target1.headers,
        body: Buffer.from(validPng),
      });
      expect(putRes.status).toBe(200);

      // User B cannot hijack User A's objectKey in POST /receipt-jobs
      const hijackRes = await fetch(`${stack.api2Url}/api/v1/receipt-jobs`, {
        method: "POST",
        headers: {
          Cookie: cookieB,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          objectKeys: [target1.objectKey],
          sourceType: "receipt_photo",
        }),
      });
      expect(hijackRes.status).toBe(403);

      // Queue VLM vision extraction JSON on MockLlmServer
      stack.mockLlm.queueResponse("primary", {
        json: {
          purchasedAt: "2026-12-25",
          items: [
            {
              rawText: "鲜土鸡蛋 12枚",
              name: "鸡蛋",
              category: "egg_dairy",
              quantity: 12,
              unit: "个",
              location: "fridge",
              estimatedShelfLifeDays: 14,
              confidence: 0.96,
              isFood: true,
            },
            {
              rawText: "番茄 500g",
              name: "西红柿",
              category: "vegetable",
              quantity: 500,
              unit: "g",
              location: "fridge",
              estimatedShelfLifeDays: 5,
              confidence: 0.93,
              isFood: true,
            },
            {
              rawText: "中号环保购物袋",
              name: "购物袋",
              category: "non_food",
              quantity: 1,
              unit: "个",
              location: "pantry",
              estimatedShelfLifeDays: null,
              confidence: 0.99,
              isFood: false,
            },
          ],
        },
        usage: { prompt_tokens: 600, completion_tokens: 180 },
      });

      const jobRes = await fetch(`${stack.api1Url}/api/v1/receipt-jobs`, {
        method: "POST",
        headers: {
          Cookie: cookieA,
          "Content-Type": "application/json",
          "Idempotency-Key": `job1_${suffix}`,
        },
        body: JSON.stringify({
          objectKeys: [target1.objectKey],
          sourceType: "receipt_photo",
        }),
      });
      expect(jobRes.status).toBe(202);
      const { jobId } = (await jobRes.json()) as {
        jobId: string;
        status: string;
      };

      // Subscribe to live operator progress SSE via api-2 (cross-replica!)
      const jobStreamRes = await fetch(
        `${stack.api2Url}/api/v1/receipt-jobs/${jobId}/stream`,
        { headers: { Cookie: cookieA } },
      );
      expect(jobStreamRes.status).toBe(200);
      const jobFrames = await new SseStreamReader(jobStreamRes).readAll(20_000);
      const jobEvents = jobFrames.map(
        (f) => f.data as ReceiptJobProgressEvent,
      );

      const opEvents = jobEvents.filter(
        (e): e is Extract<ReceiptJobProgressEvent, { type: "operator_progress" }> =>
          e.type === "operator_progress",
      );
      expect(opEvents.length).toBeGreaterThanOrEqual(4);
      expect(opEvents.some((e) => e.operator === "VlmExtractAndRepairOp")).toBe(
        true,
      );

      const completedEvt = jobEvents.find(
        (e): e is Extract<ReceiptJobProgressEvent, { type: "job_completed" }> =>
          e.type === "job_completed",
      );
      expect(completedEvt).toBeDefined();
      expect(completedEvt!.cacheHit).toBe(false);
      const draftId = completedEvt!.draftId;

      // Verify draft is pending_review and inventory is STILL empty prior to confirmation
      const draftRes = await fetch(
        `${stack.api2Url}/api/v1/intake-drafts/${draftId}`,
        { headers: { Cookie: cookieA } },
      );
      expect(draftRes.status).toBe(200);
      const { draft } = (await draftRes.json()) as { draft: IntakeDraft };
      expect(draft.status).toBe("pending_review");
      expect(draft.items.length).toBe(3);

      const invBeforeConfirm = (await (
        await fetch(`${stack.api1Url}/api/v1/inventory`, {
          headers: { Cookie: cookieA },
        })
      ).json()) as { items: unknown[] };
      expect(invBeforeConfirm.items).toHaveLength(0);

      // Multi-user isolation: User B gets 404 on User A's job & draft, and raw tenantPool sees 0 rows
      const bJobRes = await fetch(
        `${stack.api2Url}/api/v1/receipt-jobs/${jobId}`,
        { headers: { Cookie: cookieB } },
      );
      expect(bJobRes.status).toBe(404);

      const bDraftRes = await fetch(
        `${stack.api2Url}/api/v1/intake-drafts/${draftId}`,
        { headers: { Cookie: cookieB } },
      );
      expect(bDraftRes.status).toBe(404);

      await stack.txManager.withTenantRead(userB.id, async (client) => {
        const jobs = await client.query("SELECT id FROM receipt_jobs");
        const drafts = await client.query("SELECT id FROM intake_drafts");
        expect(jobs.rows).toEqual([]);
        expect(drafts.rows).toEqual([]);
      });

      // Confirm draft (keep food items selected, non-food unselected) -> populates inventory & reconciles shopping list
      const confirmPayload = {
        purchasedAt: "2026-12-25T08:00:00.000Z",
        items: draft.items.map((item) => ({
          id: item.id,
          name: item.name,
          category: item.category,
          quantity: item.name === "鸡蛋" ? 10 : item.quantity,
          unit: item.unit,
          location: item.location,
          expiresAt: item.expiresAt,
          selected: item.isFood,
        })),
      };

      const confirm1 = await fetch(
        `${stack.api1Url}/api/v1/intake-drafts/${draftId}/confirm`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(confirmPayload),
        },
      );
      expect(confirm1.status).toBe(200);
      const confirm1Json = (await confirm1.json()) as {
        alreadyConfirmed: boolean;
        createdItems: Array<{ id: string; name: string; quantity: number }>;
        reconciledShoppingItems?: Array<{
          id: string;
          status: string;
          linkedDraftId: string | null;
        }>;
      };
      expect(confirm1Json.alreadyConfirmed).toBe(false);
      expect(confirm1Json.createdItems).toHaveLength(2);
      expect(
        confirm1Json.createdItems.find((i) => i.name === "鸡蛋")?.quantity,
      ).toBe(10);
      expect(confirm1Json.reconciledShoppingItems).toHaveLength(1);
      expect(confirm1Json.reconciledShoppingItems?.[0]).toMatchObject({
        id: shopTomato.id,
        status: "purchased",
        linkedDraftId: draftId,
      });

      // Repeat confirm -> idempotent (no duplicate inventory)
      const confirm2 = await fetch(
        `${stack.api2Url}/api/v1/intake-drafts/${draftId}/confirm`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(confirmPayload),
        },
      );
      expect(confirm2.status).toBe(200);
      expect(
        ((await confirm2.json()) as { alreadyConfirmed: boolean })
          .alreadyConfirmed,
      ).toBe(true);

      const invAfterConfirm = (await (
        await fetch(`${stack.api1Url}/api/v1/inventory`, {
          headers: { Cookie: cookieA },
        })
      ).json()) as { items: Array<{ id: string }> };
      expect(invAfterConfirm.items).toHaveLength(2);

      // User B still sees 0 inventory items & gets 404 on User A's inventory item
      const bInvList = (await (
        await fetch(`${stack.api2Url}/api/v1/inventory`, {
          headers: { Cookie: cookieB },
        })
      ).json()) as { items: unknown[] };
      expect(bInvList.items).toEqual([]);

      const bInvGet = await fetch(
        `${stack.api2Url}/api/v1/inventory/${confirm1Json.createdItems[0]!.id}`,
        {
          method: "PATCH",
          headers: {
            Cookie: cookieB,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ quantity: 999 }),
        },
      );
      expect(bInvGet.status).toBe(404);

      // Wait for credit settlement to complete
      await waitUntil(async () => {
        const res = await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: cookieA },
        });
        const body = (await res.json()) as {
          account: { frozenCredits: number };
        };
        return body.account.frozenCredits === 0;
      });

      const creditsAfterVision = (await (
        await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: cookieA },
        })
      ).json()) as {
        account: { balanceCredits: number; frozenCredits: number };
      };
      expect(creditsAfterVision.account.balanceCredits).toBeLessThan(10_000);
      const balanceBeforeSpoof = creditsAfterVision.account.balanceCredits;

      // 3. Spoofed magic bytes (fake.jpg with text payload) -> rejected cleanly & full credit refund
      const spoofBytes = Buffer.from(
        "THIS IS PLAIN TEXT NOT A REAL JPEG IMAGE FILE!!!",
      );
      const spoofPresign = await fetch(
        `${stack.api1Url}/api/v1/receipt-uploads/presign`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            files: [
              {
                filename: "fake.jpg",
                contentType: "image/jpeg",
                sizeBytes: spoofBytes.byteLength,
              },
            ],
          }),
        },
      );
      expect(spoofPresign.status).toBe(200);
      const spoofTarget = (
        (await spoofPresign.json()) as {
          targets: Array<{
            objectKey: string;
            uploadUrl: string;
            headers: Record<string, string>;
          }>;
        }
      ).targets[0]!;
      stack.trackObjectKey(spoofTarget.objectKey);

      const spoofPut = await fetch(spoofTarget.uploadUrl, {
        method: "PUT",
        headers: spoofTarget.headers,
        body: spoofBytes,
      });
      expect(spoofPut.status).toBe(200);

      const visionReqCountBeforeSpoof = stack.mockLlm
        .getRequests()
        .filter((r) => r.endpoint === "chat/completions").length;

      const spoofJobRes = await fetch(`${stack.api1Url}/api/v1/receipt-jobs`, {
        method: "POST",
        headers: {
          Cookie: cookieA,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ objectKeys: [spoofTarget.objectKey] }),
      });
      expect(spoofJobRes.status).toBe(202);
      const { jobId: spoofJobId } = (await spoofJobRes.json()) as {
        jobId: string;
      };

      const spoofStreamRes = await fetch(
        `${stack.api2Url}/api/v1/receipt-jobs/${spoofJobId}/stream`,
        { headers: { Cookie: cookieA } },
      );
      expect(spoofStreamRes.status).toBe(200);
      const spoofFrames = await new SseStreamReader(spoofStreamRes).readAll(
        15_000,
      );
      const spoofFailed = spoofFrames
        .map((f) => f.data as ReceiptJobProgressEvent)
        .find((e) => e.type === "job_failed");
      expect(spoofFailed).toBeDefined();
      expect(spoofFailed?.code).toBe("UNSUPPORTED_MEDIA_TYPE");

      // Zero VLM call made for spoofed magic bytes, zero inventory added, full credit refund
      const visionReqCountAfterSpoof = stack.mockLlm
        .getRequests()
        .filter((r) => r.endpoint === "chat/completions").length;
      expect(visionReqCountAfterSpoof).toBe(visionReqCountBeforeSpoof);

      await waitUntil(async () => {
        const res = await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: cookieA },
        });
        const body = (await res.json()) as {
          account: { frozenCredits: number };
        };
        return body.account.frozenCredits === 0;
      });
      const creditsAfterSpoof = (await (
        await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: cookieA },
        })
      ).json()) as {
        account: { balanceCredits: number; frozenCredits: number };
      };
      expect(creditsAfterSpoof.account.balanceCredits).toBe(balanceBeforeSpoof);

      // 4. Duplicate image hash cache hit -> cacheHit: true & full credit refund
      const dupPresign = await fetch(
        `${stack.api2Url}/api/v1/receipt-uploads/presign`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            files: [
              {
                filename: "supermarket-dup.png",
                contentType: "image/png",
                sizeBytes: validPng.byteLength,
              },
            ],
          }),
        },
      );
      expect(dupPresign.status).toBe(200);
      const dupTarget = (
        (await dupPresign.json()) as {
          targets: Array<{
            objectKey: string;
            uploadUrl: string;
            headers: Record<string, string>;
          }>;
        }
      ).targets[0]!;
      stack.trackObjectKey(dupTarget.objectKey);

      const dupPut = await fetch(dupTarget.uploadUrl, {
        method: "PUT",
        headers: dupTarget.headers,
        body: Buffer.from(validPng),
      });
      expect(dupPut.status).toBe(200);

      const dupJobRes = await fetch(`${stack.api1Url}/api/v1/receipt-jobs`, {
        method: "POST",
        headers: {
          Cookie: cookieA,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ objectKeys: [dupTarget.objectKey] }),
      });
      expect(dupJobRes.status).toBe(202);
      const { jobId: dupJobId } = (await dupJobRes.json()) as {
        jobId: string;
      };

      const dupStreamRes = await fetch(
        `${stack.api1Url}/api/v1/receipt-jobs/${dupJobId}/stream`,
        { headers: { Cookie: cookieA } },
      );
      expect(dupStreamRes.status).toBe(200);
      const dupFrames = await new SseStreamReader(dupStreamRes).readAll(15_000);
      const dupCompleted = dupFrames
        .map((f) => f.data as ReceiptJobProgressEvent)
        .find(
          (e): e is Extract<ReceiptJobProgressEvent, { type: "job_completed" }> =>
            e.type === "job_completed",
        );
      expect(dupCompleted).toBeDefined();
      expect(dupCompleted!.cacheHit).toBe(true);

      // Zero new VLM requests on cache hit
      expect(
        stack.mockLlm
          .getRequests()
          .filter((r) => r.endpoint === "chat/completions").length,
      ).toBe(visionReqCountAfterSpoof);

      await waitUntil(async () => {
        const res = await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: cookieA },
        });
        const body = (await res.json()) as {
          account: { frozenCredits: number };
        };
        return body.account.frozenCredits === 0;
      });
      const creditsAfterCacheHit = (await (
        await fetch(`${stack.api1Url}/api/v1/credits`, {
          headers: { Cookie: cookieA },
        })
      ).json()) as {
        account: { balanceCredits: number; frozenCredits: number };
      };
      expect(creditsAfterCacheHit.account.balanceCredits).toBe(
        balanceBeforeSpoof,
      );

      // 5. Exhaust credits -> 402 INSUFFICIENT_CREDITS -> Admin top-up restores ability
      const drainDelta = -(creditsAfterCacheHit.account.balanceCredits - 10);
      const drainRes = await fetch(
        `${stack.api1Url}/api/v1/admin/users/${userA.id}/credits`,
        {
          method: "POST",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            deltaCredits: drainDelta,
            reason: "E2E test credit exhaustion",
          }),
        },
      );
      expect(drainRes.status).toBe(200);

      // Vision job fails immediately with 402 INSUFFICIENT_CREDITS
      const noCreditJobRes = await fetch(
        `${stack.api2Url}/api/v1/receipt-jobs`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ objectKeys: [target1.objectKey] }),
        },
      );
      expect(noCreditJobRes.status).toBe(402);
      expect(await noCreditJobRes.json()).toMatchObject({
        error: { code: "INSUFFICIENT_CREDITS" },
      });

      // Chat fails immediately with 402 INSUFFICIENT_CREDITS
      const convRes = await fetch(`${stack.api1Url}/api/v1/conversations`, {
        method: "POST",
        headers: {
          Cookie: cookieA,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "额度不足测试" }),
      });
      const { conversation } = (await convRes.json()) as {
        conversation: { id: string };
      };
      const noCreditChatRes = await fetch(
        `${stack.api1Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "试试看" }),
        },
      );
      expect(noCreditChatRes.status).toBe(402);
      expect(await noCreditChatRes.json()).toMatchObject({
        error: { code: "INSUFFICIENT_CREDITS" },
      });

      // Admin tops up User A credits -> chat works again
      const topupRes = await fetch(
        `${stack.api2Url}/api/v1/admin/users/${userA.id}/credits`,
        {
          method: "POST",
          headers: {
            Cookie: adminCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            deltaCredits: 5_000,
            reason: "E2E test admin top-up",
          }),
        },
      );
      expect(topupRes.status).toBe(200);

      stack.mockLlm.queueResponse("primary", {
        textChunks: ["额度已恢复。"],
      });
      const restoredChatRes = await fetch(
        `${stack.api1Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: cookieA,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "现在可以聊了吗" }),
        },
      );
      expect(restoredChatRes.status).toBe(200);
      const restoredFrames = await new SseStreamReader(restoredChatRes).readAll(
        15_000,
      );
      expect(restoredFrames.some((f) => f.event === "done")).toBe(true);
    },
    60_000,
  );
});
