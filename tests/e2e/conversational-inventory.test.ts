import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Conversation,
  DecidePendingActionOutput,
  InventoryItem,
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

describe("E2E-CONVERSATIONAL-INVENTORY-ADD-ADJUST (ADR 0015)", () => {
  it("gates conversational inventory_propose_add and inventory_propose_adjust via PendingAction with overridePayload and idempotency", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-cinv-"));

    let knownGreensId = "";
    let knownTofuId = "";

    const { streamFn } = createFakePiStreamFn((_, idx) => {
      if (idx === 0) {
        return {
          toolCalls: [
            {
              id: "tc_add_1",
              name: "inventory_propose_add",
              arguments: {
                items: [
                  {
                    name: "小青菜",
                    category: "vegetable",
                    quantity: 2,
                    unit: "把",
                    location: "fridge",
                    estimatedShelfLifeDays: 4,
                  },
                  {
                    name: "嫩豆腐",
                    category: "egg_dairy",
                    quantity: 1,
                    unit: "盒",
                    location: "fridge",
                    estimatedShelfLifeDays: 3,
                  },
                ],
                reason: "菜市场刚买",
              },
            },
          ],
        };
      }
      if (idx === 1) {
        return {
          text: "已为你起草入库确认卡片，请核对数量后点击确认。",
        };
      }
      if (idx === 2) {
        return {
          toolCalls: [
            {
              id: "tc_search_1",
              name: "inventory_search",
              arguments: {},
            },
          ],
        };
      }
      if (idx === 3) {
        return {
          toolCalls: [
            {
              id: "tc_adj_1",
              name: "inventory_propose_adjust",
              arguments: {
                items: [
                  {
                    itemId: knownGreensId,
                    itemName: "小青菜",
                    setQuantity: 1,
                    status: "low",
                    reason: "只剩 1 把",
                  },
                  {
                    itemId: knownTofuId,
                    itemName: "嫩豆腐",
                    setQuantity: 0,
                    status: "discarded",
                    reason: "变质丢弃",
                  },
                ],
                summary: "更新青菜余量并报损嫩豆腐",
              },
            },
          ],
        };
      }
      return {
        text: "已生成盘点确认卡片，确认后将更新库存。",
      };
    });

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-08T08:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "对话管库存" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    // Turn 1: Propose adding 2 items
    const addMsgRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "刚在菜市场买了 2 把小青菜和 1 盒嫩豆腐" }),
      },
    );
    expect(addMsgRes.status).toBe(200);
    const addEvents = parseSseEvents(await addMsgRes.text());
    const addDone = addEvents.find((e) => e.type === "done");
    expect(addDone?.type).toBe("done");
    const addPa =
      addDone?.type === "done" ? addDone.pendingActions[0] : undefined;
    expect(addPa?.actionType).toBe("inventory_add");
    expect(addPa?.status).toBe("pending");

    // Inventory MUST remain untouched before user confirmation
    const beforeApproveInv = (await (
      await ctx.request("/api/v1/inventory")
    ).json()) as { items: InventoryItem[] };
    expect(beforeApproveInv.items).toHaveLength(0);

    // Approve with overridePayload adjusting 小青菜 to 3 把
    const approveAddRes = await ctx.request(
      `/api/v1/pending-actions/${addPa!.id}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: "approve",
          overridePayload: {
            items: [
              {
                name: "小青菜",
                category: "vegetable",
                quantity: 3,
                unit: "把",
                location: "fridge",
                estimatedShelfLifeDays: 4,
              },
              {
                name: "嫩豆腐",
                category: "egg_dairy",
                quantity: 1,
                unit: "盒",
                location: "fridge",
                estimatedShelfLifeDays: 3,
              },
            ],
          },
        }),
      },
    );
    expect(approveAddRes.status).toBe(200);
    const approveAddOut = (await approveAddRes.json()) as DecidePendingActionOutput;
    expect(approveAddOut.alreadyDecided).toBe(false);

    // Repeat approve stays idempotent
    const repeatAdd = (await (
      await ctx.request(`/api/v1/pending-actions/${addPa!.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      })
    ).json()) as DecidePendingActionOutput;
    expect(repeatAdd.alreadyDecided).toBe(true);

    const afterAddInv = (await (
      await ctx.request("/api/v1/inventory")
    ).json()) as { items: InventoryItem[] };
    expect(afterAddInv.items).toHaveLength(2);
    const greens = afterAddInv.items.find((i) => i.name === "小青菜")!;
    const tofu = afterAddInv.items.find((i) => i.name === "嫩豆腐")!;
    expect(greens.quantity).toBe(3);
    expect(greens.expiresAt).toBe("2026-12-12T08:00:00.000Z");
    knownGreensId = greens.id;
    knownTofuId = tofu.id;

    // Turn 2: Propose adjusting existing items
    const adjMsgRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "盘点一下：小青菜剩 1 把，嫩豆腐坏了我扔了" }),
      },
    );
    expect(adjMsgRes.status).toBe(200);
    const adjEvents = parseSseEvents(await adjMsgRes.text());
    const adjDone = adjEvents.find((e) => e.type === "done");
    const adjPa =
      adjDone?.type === "done" ? adjDone.pendingActions[0] : undefined;
    expect(adjPa?.actionType).toBe("inventory_adjust");

    const approveAdjRes = await ctx.request(
      `/api/v1/pending-actions/${adjPa!.id}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      },
    );
    expect(approveAdjRes.status).toBe(200);

    const afterAdjInv = (await (
      await ctx.request("/api/v1/inventory")
    ).json()) as { items: InventoryItem[] };
    const updatedGreens = afterAdjInv.items.find((i) => i.id === knownGreensId)!;
    const updatedTofu = afterAdjInv.items.find((i) => i.id === knownTofuId)!;
    expect(updatedGreens.quantity).toBe(1);
    expect(updatedGreens.status).toBe("low");
    expect(updatedTofu.quantity).toBe(0);
    expect(updatedTofu.status).toBe("discarded");
  });
});
