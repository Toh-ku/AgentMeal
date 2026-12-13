import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Conversation,
  DecidePendingActionOutput,
  InventoryItem,
  MealLog,
} from "@agent-meal/protocol";
import { createFakePiStreamFn } from "@agent-meal/adapters";
import { FakeClock, SequentialIdGenerator } from "@agent-meal/fakes";
import { createAuthenticatedServer } from "./helpers/auth-client.js";
import { parseSseEvents } from "./helpers/sse.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-MEAL-ADOPT-COMPOSITE (ADR 0016)", () => {
  it("executes meal_adopt atomically in one transaction with overridePayload, idempotency, and allergen hard block", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-adopt-"));

    let tomatoId = "";
    let eggId = "";
    let peanutId = "";

    const { streamFn } = createFakePiStreamFn((_, idx) => {
      if (idx === 0) {
        return {
          toolCalls: [
            {
              id: "tc_adopt_safe",
              name: "meal_propose_adopt",
              arguments: {
                mealDate: "2026-12-08T18:00:00.000Z",
                mealSlot: "dinner",
                title: "番茄滑蛋",
                usedItems: [
                  { itemId: tomatoId, name: "西红柿", quantity: 2, unit: "个" },
                  { itemId: eggId, name: "鸡蛋", quantity: 3, unit: "个" },
                ],
                consumeItems: [
                  {
                    itemId: tomatoId,
                    itemName: "西红柿",
                    deltaQty: 2,
                    unitNote: "按2个中号估算",
                    reason: "做番茄滑蛋",
                  },
                  {
                    itemId: eggId,
                    itemName: "鸡蛋",
                    deltaQty: 3,
                    unitNote: "3枚鸡蛋",
                    reason: "做番茄滑蛋",
                  },
                ],
                notes: "15分钟快手晚餐",
              },
            },
          ],
        };
      }
      if (idx === 1) {
        return {
          text: "已为你生成「番茄滑蛋」组合确认卡，确认后将同步记录晚餐并扣减西红柿和鸡蛋库存。",
        };
      }
      if (idx === 2) {
        return {
          toolCalls: [
            {
              id: "tc_adopt_allergen",
              name: "meal_propose_adopt",
              arguments: {
                mealDate: "2026-12-08T19:00:00.000Z",
                mealSlot: "dinner",
                title: "凉拌家常菜",
                usedItems: [
                  { itemId: peanutId, name: "花生米", quantity: 1, unit: "袋" },
                ],
                consumeItems: [
                  {
                    itemId: peanutId,
                    itemName: "花生米",
                    deltaQty: 1,
                    unitNote: "整袋",
                    reason: "做凉拌菜",
                  },
                ],
                notes: "测试过敏拦截",
              },
            },
          ],
        };
      }
      return {
        text: "抱歉，检测到过敏原已取消提案，请改选安全菜品。",
      };
    });

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-08T18:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await ctx.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allergens: ["花生"] }),
    });

    const createItem = async (body: Record<string, unknown>) => {
      const res = await ctx.request("/api/v1/inventory", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { item: InventoryItem };
      return data.item;
    };

    tomatoId = (
      await createItem({
        name: "西红柿",
        category: "vegetable",
        quantity: 3,
        unit: "个",
        location: "fridge",
      })
    ).id;
    eggId = (
      await createItem({
        name: "鸡蛋",
        category: "egg_dairy",
        quantity: 6,
        unit: "个",
        location: "fridge",
      })
    ).id;
    peanutId = (
      await createItem({
        name: "花生米",
        category: "snack",
        quantity: 1,
        unit: "袋",
        location: "pantry",
      })
    ).id;

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "组合确认测试" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    // Turn 1: Safe meal_adopt proposal
    const msg1 = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "今晚就做番茄滑蛋吧" }),
      },
    );
    expect(msg1.status).toBe(200);
    const events1 = parseSseEvents(await msg1.text());
    const done1 = events1.find((e) => e.type === "done");
    expect(done1?.type).toBe("done");
    const adoptPa =
      done1?.type === "done" ? done1.pendingActions[0] : undefined;
    expect(adoptPa?.actionType).toBe("meal_adopt");
    expect(adoptPa?.status).toBe("pending");

    // Before approval: 0 meal logs, inventory unchanged
    const logsBefore = (await (await ctx.request("/api/v1/meal-logs")).json()) as {
      logs: MealLog[];
    };
    expect(logsBefore.logs).toHaveLength(0);

    // Approve with overridePayload adjusting eggs from 3 -> 2
    const approveRes = await ctx.request(
      `/api/v1/pending-actions/${adoptPa!.id}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: "approve",
          overridePayload: {
            consumeItems: [
              {
                itemId: tomatoId,
                itemName: "西红柿",
                deltaQty: 2,
                reason: "做番茄滑蛋",
              },
              {
                itemId: eggId,
                itemName: "鸡蛋",
                deltaQty: 2,
                reason: "做番茄滑蛋",
              },
            ],
          },
        }),
      },
    );
    expect(approveRes.status).toBe(200);
    const approveOut = (await approveRes.json()) as DecidePendingActionOutput;
    expect(approveOut.alreadyDecided).toBe(false);

    // Repeat approve stays idempotent
    const repeatOut = (await (
      await ctx.request(`/api/v1/pending-actions/${adoptPa!.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      })
    ).json()) as DecidePendingActionOutput;
    expect(repeatOut.alreadyDecided).toBe(true);

    // Verify atomic result: 1 meal log + tomato=1 + egg=4
    const logsAfter = (await (await ctx.request("/api/v1/meal-logs")).json()) as {
      logs: MealLog[];
    };
    expect(logsAfter.logs).toHaveLength(1);
    expect(logsAfter.logs[0]?.title).toBe("番茄滑蛋");

    const invAfter = (await (await ctx.request("/api/v1/inventory")).json()) as {
      items: InventoryItem[];
    };
    expect(invAfter.items.find((i) => i.id === tomatoId)?.quantity).toBe(1);
    expect(invAfter.items.find((i) => i.id === eggId)?.quantity).toBe(4);

    // Turn 2: Allergen meal_adopt proposal MUST be deterministically blocked
    const msg2 = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "再来个凉拌花生米" }),
      },
    );
    expect(msg2.status).toBe(200);
    const events2 = parseSseEvents(await msg2.text());
    const done2 = events2.find((e) => e.type === "done");
    expect(done2?.type).toBe("done");
    if (done2?.type === "done") {
      expect(done2.pendingActions).toHaveLength(0);
    }

    const audits = ctx.auditRepo.listRecent(20);
    expect(audits.some((a) => a.eventType === "allergen.blocked")).toBe(true);
  });
});
