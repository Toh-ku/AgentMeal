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
import {
  createFakePiStreamFn,
  type ScriptedAssistantTurn,
} from "@agent-meal/adapters";
import { FakeClock, SequentialIdGenerator } from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { parseSseEvents } from "./helpers/sse.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-PENDING-ACTION-GATE", () => {
  it("keeps inventory & meal_logs unchanged until user approves PendingAction, and enforces approve idempotency", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-pa-"));
    let eggId = "";

    const { streamFn } = createFakePiStreamFn(
      (_, idx): ScriptedAssistantTurn => {
        if (idx === 0) {
          return {
            toolCalls: [
              {
                id: "tc_consume",
                name: "inventory_propose_consume",
                arguments: {
                  mealTitle: "番茄滑蛋",
                  items: [
                    {
                      itemId: eggId,
                      deltaQty: 2,
                      reason: "做番茄滑蛋消耗2个鸡蛋",
                    },
                  ],
                },
              },
              {
                id: "tc_meal",
                name: "meal_log_propose_record",
                arguments: {
                  mealDate: "2026-12-06T18:30:00.000Z",
                  mealSlot: "dinner",
                  title: "番茄滑蛋",
                  usedItems: [
                    { itemId: eggId, name: "鸡蛋", quantity: 2, unit: "个" },
                  ],
                },
              },
            ],
          };
        }
        return {
          text: "已为您生成「扣减库存」与「记录晚餐：番茄滑蛋」待确认卡片，请点击确认生效。",
        };
      },
    );

    const ctx = createServerApp({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-06T18:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const invRes = await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "鸡蛋",
        category: "egg_dairy",
        quantity: 6,
        unit: "个",
        location: "fridge",
      }),
    });
    const { item: egg } = (await invRes.json()) as { item: InventoryItem };
    eggId = egg.id;

    const convRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "晚餐确认" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    const sseRes = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "就做番茄滑蛋吧" }),
      },
    );
    const events = parseSseEvents(await sseRes.text());
    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type !== "done") return;

    expect(done.pendingActions).toHaveLength(2);
    const consumeAction = done.pendingActions.find(
      (a) => a.actionType === "inventory_consume",
    )!;
    const mealAction = done.pendingActions.find(
      (a) => a.actionType === "meal_log_record",
    )!;

    const preInv = (await (
      await ctx.app.request("/api/v1/inventory")
    ).json()) as { items: InventoryItem[] };
    expect(preInv.items[0]?.quantity).toBe(6);
    const preMeals = (await (
      await ctx.app.request("/api/v1/meal-logs")
    ).json()) as { logs: MealLog[] };
    expect(preMeals.logs).toHaveLength(0);

    const dec1 = (await (
      await ctx.app.request(`/api/v1/pending-actions/${consumeAction.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      })
    ).json()) as DecidePendingActionOutput;
    expect(dec1.alreadyDecided).toBe(false);
    expect(dec1.pendingAction.status).toBe("approved");

    const dec2 = (await (
      await ctx.app.request(`/api/v1/pending-actions/${consumeAction.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      })
    ).json()) as DecidePendingActionOutput;
    expect(dec2.alreadyDecided).toBe(true);

    await ctx.app.request(`/api/v1/pending-actions/${mealAction.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });

    const postInv = (await (
      await ctx.app.request("/api/v1/inventory")
    ).json()) as { items: InventoryItem[] };
    expect(postInv.items[0]?.quantity).toBe(4);

    const postMeals = (await (
      await ctx.app.request("/api/v1/meal-logs")
    ).json()) as { logs: MealLog[] };
    expect(postMeals.logs).toHaveLength(1);
    expect(postMeals.logs[0]?.title).toBe("番茄滑蛋");
  });
});
