import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHAT_ESTIMATED_FREEZE_CREDITS } from "@agent-meal/core";
import {
  SseStreamReader,
  extractCookie,
  startDistributedStack,
  waitUntil,
  type DistributedStack,
} from "../helpers/distributed-stack.js";

describe("Distributed E2E: Multi-Replica SSE Failover, Confirm Gate, Allergen Guard & Cancel", () => {
  let stack: DistributedStack;

  beforeAll(async () => {
    stack = await startDistributedStack({
      sseKeepaliveMs: 250,
    });
  }, 60_000);

  afterAll(async () => {
    await stack?.cleanup();
  }, 30_000);

  it(
    "E2E-DIST-SSE-FAILOVER + E2E-PENDING-ACTION-GATE + E2E-ALLERGEN-GUARD: survives killing api-1 mid-stream with zero dropped/duplicate chars and enforces confirm & allergen gates",
    async () => {
      const suffix = stack.stackId;
      const adminUsername = `e2e_dist_admin_${suffix}`;
      const userUsername = `e2e_dist_user_${suffix}`;

      // 1. Bootstrap admin on api-1 -> create invite on api-1 -> register user on api-2
      const bootRes = await fetch(`${stack.api1Url}/api/v1/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: adminUsername,
          password: "AdminPassword123!",
        }),
      });
      expect(bootRes.status).toBe(201);
      const adminCookie = extractCookie(bootRes);
      const bootJson = (await bootRes.json()) as {
        user: { id: string; role: string };
      };
      expect(bootJson.user.role).toBe("admin");
      stack.trackUserId(bootJson.user.id);

      const inviteRes = await fetch(`${stack.api1Url}/api/v1/admin/invites`, {
        method: "POST",
        headers: {
          Cookie: adminCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxUses: 2, note: "e2e failover test" }),
      });
      expect(inviteRes.status).toBe(201);
      const { invite } = (await inviteRes.json()) as {
        invite: { code: string };
      };

      const regRes = await fetch(`${stack.api2Url}/api/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: userUsername,
          password: "UserPassword123!",
          inviteCode: invite.code,
        }),
      });
      expect(regRes.status).toBe(201);
      const userCookie = extractCookie(regRes);
      const regJson = (await regRes.json()) as { user: { id: string } };
      stack.trackUserId(regJson.user.id);

      // User receives initial credits (cross-replica readable from api-1)
      const initialCreditsRes = await fetch(`${stack.api1Url}/api/v1/credits`, {
        headers: { Cookie: userCookie },
      });
      expect(initialCreditsRes.status).toBe(200);
      const initialCreditsJson = (await initialCreditsRes.json()) as {
        account: { balanceCredits: number; frozenCredits: number };
      };
      expect(initialCreditsJson.account.balanceCredits).toBe(10_000);
      expect(initialCreditsJson.account.frozenCredits).toBe(0);

      // 2. Create conversation on api-1 & stream long response, then KILL api-1 mid-stream
      const convRes = await fetch(`${stack.api1Url}/api/v1/conversations`, {
        method: "POST",
        headers: {
          Cookie: userCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "跨副本断线续流测试" }),
      });
      expect(convRes.status).toBe(201);
      const { conversation } = (await convRes.json()) as {
        conversation: { id: string };
      };

      const chunks = Array.from(
        { length: 14 },
        (_, i) => `【第${i + 1}段】番茄滑蛋步骤说明(${i + 1})。`,
      );
      const expectedFullText = chunks.join("");

      stack.mockLlm.queueResponse("primary", {
        textChunks: chunks,
        chunkDelayMs: 90,
        usage: { prompt_tokens: 400, completion_tokens: 200 },
      });

      const msgRes = await fetch(
        `${stack.api1Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "请详细告诉我今晚怎么做番茄滑蛋" }),
        },
      );
      expect(msgRes.status).toBe(200);

      const api1Reader = new SseStreamReader(msgRes);
      const api1Seqs: number[] = [];
      let api1Text = "";
      let lastSeqFromApi1 = 0;

      while (api1Seqs.length < 3) {
        const frame = await api1Reader.nextFrame(15_000);
        expect(frame).not.toBeNull();
        if (!frame) break;
        const seq = Number(frame.id);
        expect(Number.isInteger(seq) && seq > 0).toBe(true);
        api1Seqs.push(seq);
        lastSeqFromApi1 = seq;
        if (frame.event === "text_delta") {
          api1Text += (frame.data as { delta: string }).delta;
        }
      }
      expect(lastSeqFromApi1).toBeGreaterThanOrEqual(3);
      expect(api1Text.length).toBeGreaterThan(0);

      // Hard-kill api-1 mid-stream!
      await api1Reader.close();
      await stack.killApi1();
      expect(stack.isApi1Alive()).toBe(false);
      await expect(
        fetch(`${stack.api1Url}/healthz`, { headers: { Connection: "close" } }),
      ).rejects.toThrow();

      // Reconnect client to api-2 with ?afterSeq=<lastSeqFromApi1>
      const resumeRes = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/stream?afterSeq=${lastSeqFromApi1}`,
        {
          headers: { Cookie: userCookie },
        },
      );
      expect(resumeRes.status).toBe(200);

      const api2Reader = new SseStreamReader(resumeRes);
      const api2Frames = await api2Reader.readAll(20_000);

      const api2Seqs: number[] = [];
      let api2Text = "";
      let donePayload: {
        assistantMessageId: string;
        content: string;
      } | null = null;

      for (const frame of api2Frames) {
        const seq = Number(frame.id);
        expect(Number.isInteger(seq) && seq > lastSeqFromApi1).toBe(true);
        api2Seqs.push(seq);
        if (frame.event === "text_delta") {
          api2Text += (frame.data as { delta: string }).delta;
        } else if (frame.event === "done") {
          donePayload = frame.data as {
            assistantMessageId: string;
            content: string;
          };
        }
      }

      expect(donePayload).not.toBeNull();
      expect(donePayload!.assistantMessageId).toBeTruthy();

      // Strict contiguous sequence check: zero dropped frames, zero duplicates
      const combinedSeqs = [...api1Seqs, ...api2Seqs];
      expect(new Set(combinedSeqs).size).toBe(combinedSeqs.length);
      expect(combinedSeqs).toEqual(
        Array.from({ length: combinedSeqs.length }, (_, idx) => idx + 1),
      );

      // Zero dropped characters across api-1 -> api-2 failover
      const reassembledText = `${api1Text}${api2Text}`;
      expect(reassembledText).toBe(expectedFullText);
      expect(donePayload!.content).toBe(expectedFullText);

      // Stream after terminal seq returns 204
      const finalSeq = combinedSeqs[combinedSeqs.length - 1]!;
      const postDoneRes = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/stream?afterSeq=${finalSeq}`,
        { headers: { Cookie: userCookie } },
      );
      expect(postDoneRes.status).toBe(204);

      // Credits settled after turn (worker-agent settles asynchronously right after emitting `done`)
      await waitUntil(async () => {
        const res = await fetch(`${stack.api2Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        });
        const body = (await res.json()) as {
          account: { balanceCredits: number; frozenCredits: number };
        };
        return body.account.frozenCredits === 0;
      });

      const afterTurnCredits = (await (
        await fetch(`${stack.api2Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { account: { balanceCredits: number; frozenCredits: number } };
      expect(afterTurnCredits.account.frozenCredits).toBe(0);
      expect(afterTurnCredits.account.balanceCredits).toBeLessThan(10_000);

      // 3. Verify Allergen Guard & PendingAction confirm gate (meal_adopt)
      const invRes = await fetch(`${stack.api2Url}/api/v1/inventory`, {
        method: "POST",
        headers: {
          Cookie: userCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "鸡蛋",
          category: "egg_dairy",
          quantity: 6,
          unit: "个",
          location: "fridge",
        }),
      });
      expect(invRes.status).toBe(201);
      const { item: eggItem } = (await invRes.json()) as {
        item: { id: string; quantity: number };
      };

      const profRes = await fetch(`${stack.api2Url}/api/v1/profile`, {
        method: "PUT",
        headers: {
          Cookie: userCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ allergens: ["花生"] }),
      });
      expect(profRes.status).toBe(200);

      // Turn A: model attempts meal_propose_adopt containing allergen "花生" -> deterministic block
      stack.mockLlm.queueResponses("primary", [
        {
          toolCalls: [
            {
              id: "call_allergen_1",
              name: "meal_propose_adopt",
              arguments: {
                mealDate: "2026-12-25",
                mealSlot: "dinner",
                title: "宫保鸡丁",
                usedItems: [
                  { itemId: null, name: "花生", quantity: 50, unit: "g" },
                ],
                consumeItems: [],
              },
            },
          ],
        },
        {
          textChunks: ["已拦截含花生的菜品提案，为您另行推荐清炒时蔬。"],
        },
      ]);

      const allergenChatRes = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "我想吃宫保鸡丁" }),
        },
      );
      expect(allergenChatRes.status).toBe(200);
      const allergenFrames = await new SseStreamReader(allergenChatRes).readAll(
        15_000,
      );
      const allergenDone = allergenFrames.find((f) => f.event === "done")
        ?.data as {
        pendingActions: unknown[];
      };
      expect(allergenDone.pendingActions).toEqual([]);

      // Confirm allergen.blocked audit event persisted in PG
      const auditRows = await stack.pgPools.systemPool.query<{
        event_type: string;
      }>(
        `SELECT event_type FROM audit_events WHERE user_id = $1 AND event_type = 'allergen.blocked'`,
        [regJson.user.id],
      );
      expect(auditRows.rows.length).toBeGreaterThanOrEqual(1);

      // Turn B: valid meal_propose_adopt -> PendingAction created, inventory UNCHANGED until approve
      stack.mockLlm.queueResponses("primary", [
        {
          toolCalls: [
            {
              id: "call_adopt_1",
              name: "meal_propose_adopt",
              arguments: {
                mealDate: "2026-12-25",
                mealSlot: "dinner",
                title: "番茄滑蛋",
                usedItems: [
                  { itemId: eggItem.id, name: "鸡蛋", quantity: 2, unit: "个" },
                ],
                consumeItems: [
                  {
                    itemId: eggItem.id,
                    itemName: "鸡蛋",
                    deltaQty: 2,
                    reason: "做番茄滑蛋消耗 2 个鸡蛋",
                  },
                ],
              },
            },
          ],
        },
        {
          textChunks: ["已生成番茄滑蛋采纳卡片，请确认后扣减库存。"],
        },
      ]);

      const adoptChatRes = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "就做番茄滑蛋" }),
        },
      );
      expect(adoptChatRes.status).toBe(200);
      const adoptFrames = await new SseStreamReader(adoptChatRes).readAll(15_000);
      const adoptDone = adoptFrames.find((f) => f.event === "done")?.data as {
        pendingActions: Array<{ id: string; status: string; actionType: string }>;
      };
      expect(adoptDone.pendingActions).toHaveLength(1);
      const pendingAction = adoptDone.pendingActions[0]!;
      expect(pendingAction.actionType).toBe("meal_adopt");
      expect(pendingAction.status).toBe("pending");

      // Inventory & meal_logs MUST NOT mutate before confirmation
      const invBeforeApprove = (await (
        await fetch(`${stack.api2Url}/api/v1/inventory`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { items: Array<{ id: string; quantity: number }> };
      expect(
        invBeforeApprove.items.find((i) => i.id === eggItem.id)?.quantity,
      ).toBe(6);

      const mealsBeforeApprove = (await (
        await fetch(`${stack.api2Url}/api/v1/meal-logs`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { logs: unknown[] };
      expect(mealsBeforeApprove.logs).toHaveLength(0);

      // Approve PendingAction -> mutates inventory to 4 and creates meal_log
      const approveRes1 = await fetch(
        `${stack.api2Url}/api/v1/pending-actions/${pendingAction.id}/decision`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ decision: "approve" }),
        },
      );
      expect(approveRes1.status).toBe(200);
      const approveJson1 = (await approveRes1.json()) as {
        alreadyDecided: boolean;
        pendingAction: { status: string };
      };
      expect(approveJson1.alreadyDecided).toBe(false);
      expect(approveJson1.pendingAction.status).toBe("approved");

      // Repeat approve -> idempotent, does NOT deduct again
      const approveRes2 = await fetch(
        `${stack.api2Url}/api/v1/pending-actions/${pendingAction.id}/decision`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ decision: "approve" }),
        },
      );
      expect(approveRes2.status).toBe(200);
      expect(
        ((await approveRes2.json()) as { alreadyDecided: boolean })
          .alreadyDecided,
      ).toBe(true);

      const invAfterApprove = (await (
        await fetch(`${stack.api2Url}/api/v1/inventory`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { items: Array<{ id: string; quantity: number }> };
      expect(
        invAfterApprove.items.find((i) => i.id === eggItem.id)?.quantity,
      ).toBe(4);

      const mealsAfterApprove = (await (
        await fetch(`${stack.api2Url}/api/v1/meal-logs`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { logs: Array<{ title: string }> };
      expect(mealsAfterApprove.logs).toHaveLength(1);
      expect(mealsAfterApprove.logs[0]?.title).toBe("番茄滑蛋");

      // 4. Concurrent 409 CONVERSATION_BUSY + POST /cancel with zero assistant output refunds credits
      const creditsBeforeCancel = (await (
        await fetch(`${stack.api2Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { account: { balanceCredits: number; frozenCredits: number } };

      stack.mockLlm.queueResponse("primary", {
        delayMs: 2_000,
        textChunks: ["这段延迟内容不应该发送"],
      });

      const slowMsgRes = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "慢响应待取消测试" }),
        },
      );
      expect(slowMsgRes.status).toBe(200);

      // Verify frozen credits while run is active
      const frozenCheck = (await (
        await fetch(`${stack.api2Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { account: { frozenCredits: number } };
      expect(frozenCheck.account.frozenCredits).toBe(
        CHAT_ESTIMATED_FREEZE_CREDITS,
      );

      // Concurrent turn on the same conversation returns 409 CONVERSATION_BUSY
      const busyRes = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: userCookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "并发冲突消息" }),
        },
      );
      expect(busyRes.status).toBe(409);
      expect(await busyRes.json()).toMatchObject({
        error: { code: "CONVERSATION_BUSY" },
      });

      // Cancel active run
      const cancelRes = await fetch(
        `${stack.api2Url}/api/v1/conversations/${conversation.id}/cancel`,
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

      const cancelFrames = await new SseStreamReader(slowMsgRes).readAll(15_000);
      const cancelledEvt = cancelFrames.find((f) => f.event === "cancelled")
        ?.data as {
        assistantMessageId: string | null;
      };
      expect(cancelledEvt).toBeDefined();
      expect(cancelledEvt.assistantMessageId).toBeNull();

      // Wait for worker-agent finally block to settle/refund credits
      await waitUntil(async () => {
        const res = await fetch(`${stack.api2Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        });
        const body = (await res.json()) as {
          account: { balanceCredits: number; frozenCredits: number };
        };
        return body.account.frozenCredits === 0;
      });

      const creditsAfterCancel = (await (
        await fetch(`${stack.api2Url}/api/v1/credits`, {
          headers: { Cookie: userCookie },
        })
      ).json()) as { account: { balanceCredits: number; frozenCredits: number } };
      expect(creditsAfterCancel.account.frozenCredits).toBe(0);
      expect(creditsAfterCancel.account.balanceCredits).toBe(
        creditsBeforeCancel.account.balanceCredits,
      );
    },
    60_000,
  );
});
