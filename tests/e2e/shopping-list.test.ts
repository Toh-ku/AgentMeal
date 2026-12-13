import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ConfirmIntakeDraftOutput,
  IntakeDraft,
  PendingAction,
  ShoppingListItem,
} from "@agent-meal/protocol";
import { createFakePiStreamFn } from "@agent-meal/adapters";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_PNG_BYTES,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { extractCookiePair } from "./helpers/auth-client.js";

async function bootstrapAdminCookie(
  app: ReturnType<typeof createServerApp>["app"],
): Promise<string> {
  const res = await app.request("/api/v1/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "admin_test",
      password: "AdminPassword123!",
    }),
  });
  expect(res.status).toBe(201);
  return extractCookiePair(res);
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-SHOPPING-LIST-RECONCILE (ADR 0019)", () => {
  it("gates conversational shopping list additions with PendingAction + allergen hard-block and reconciles on receipt confirmation", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-shop-"));
    const clock = new FakeClock("2026-12-11T08:00:00.000Z");

    let turnMode: "safe_add" | "allergen_add" = "safe_add";
    const { streamFn } = createFakePiStreamFn((context) => {
      const msgs = context.messages as ReadonlyArray<{ role?: string }>;
      let lastUserIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i]?.role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      const toolResultsAfterUser = msgs
        .slice(lastUserIdx + 1)
        .filter((m) => m.role === "toolResult").length;

      if (turnMode === "allergen_add") {
        if (toolResultsAfterUser === 0) {
          return {
            toolCalls: [
              {
                id: "tc_shop_allergen",
                name: "shopping_list_propose_add",
                arguments: {
                  items: [{ name: "花生酱", quantity: 1, unit: "瓶" }],
                  reason: "拌面配料",
                },
              },
            ],
          };
        }
        return { text: "检测到花生属于您的过敏原，已中止加入待买清单。" };
      }

      if (toolResultsAfterUser === 0) {
        return {
          toolCalls: [
            {
              id: "tc_shop_read",
              name: "shopping_list_get",
              arguments: { status: "pending" },
            },
          ],
        };
      }
      if (toolResultsAfterUser === 1) {
        return {
          toolCalls: [
            {
              id: "tc_shop_add",
              name: "shopping_list_propose_add",
              arguments: {
                items: [
                  { name: "西红柿", quantity: 500, unit: "g" },
                  { name: "鲜牛奶", quantity: 1, unit: "盒" },
                ],
                reason: "今晚番茄滑蛋和明天早餐补货",
              },
            },
          ],
        };
      }
      return { text: "已为你生成加入待买清单的待确认卡片，请点击确认。" };
    });

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      visionProvider: new FakeVisionIntakeProvider(),
      piStreamFn: streamFn,
      clock,
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const cookie = await bootstrapAdminCookie(ctx.app);
    const adminUser = ctx.controlRepo.findUserByUsername("admin_test")!;
    ctx.adminService.updateSharedProviderSettings(adminUser, {
      provider: "deepseek",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKey: "sk-e2e-shop-secret-key-0001",
    });

    // Set allergen = 花生
    await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ allergens: ["花生"] }),
    });

    // Create conversation and trigger safe shopping_list_propose_add
    const convRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ title: "补货规划" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: { id: string };
    };

    const msgRes = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ content: "帮我把西红柿和鲜牛奶加入待买清单" }),
      },
    );
    expect(msgRes.status).toBe(200);
    await msgRes.text();

    // Before approval, shopping list MUST remain empty (PendingAction gate!)
    const listBefore = (await (
      await ctx.app.request("/api/v1/shopping-list", { headers: { cookie } })
    ).json()) as { items: ShoppingListItem[] };
    expect(listBefore.items).toHaveLength(0);

    // Fetch pending action and approve
    const detail = (await (
      await ctx.app.request(`/api/v1/conversations/${conversation.id}`, {
        headers: { cookie },
      })
    ).json()) as { pendingActions: PendingAction[] };
    const shopAction = detail.pendingActions.find(
      (a) => a.actionType === "shopping_list_add",
    );
    expect(shopAction).toBeDefined();

    const approveRes = await ctx.app.request(
      `/api/v1/pending-actions/${shopAction!.id}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ decision: "approve" }),
      },
    );
    expect(approveRes.status).toBe(200);

    const listAfterApprove = (await (
      await ctx.app.request("/api/v1/shopping-list?status=pending", {
        headers: { cookie },
      })
    ).json()) as { items: ShoppingListItem[] };
    expect(listAfterApprove.items.map((i) => i.name).sort()).toEqual([
      "西红柿",
      "鲜牛奶",
    ]);

    // Allergen hard-block: proposing 花生酱 MUST NOT create a PendingAction
    turnMode = "allergen_add";
    const allergenRes = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ content: "顺便加一瓶花生酱" }),
      },
    );
    expect(allergenRes.status).toBe(200);
    await allergenRes.text();

    const detailAfterAllergen = (await (
      await ctx.app.request(`/api/v1/conversations/${conversation.id}`, {
        headers: { cookie },
      })
    ).json()) as { pendingActions: PendingAction[] };
    expect(
      detailAfterAllergen.pendingActions.filter(
        (a) => a.actionType === "shopping_list_add",
      ),
    ).toHaveLength(1);

    // Upload receipt containing "鲜土鸡蛋" + "西红柿" (and non-food "购物袋")
    const form = new FormData();
    form.append("sourceType", "receipt_photo");
    form.append(
      "file",
      new Blob([SAMPLE_PNG_BYTES], { type: "image/png" }),
      "receipt.png",
    );
    const uploadRes = await ctx.app.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      headers: { cookie },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const { draft } = (await uploadRes.json()) as { draft: IntakeDraft };

    // Confirm draft with synonym "有机番茄" (must reconcile pending "西红柿"!)
    const confirmItems = draft.items.map((it) => ({
      id: it.id,
      name: it.name === "西红柿" ? "有机番茄" : it.name,
      category: it.category,
      quantity: it.quantity,
      unit: it.unit,
      location: it.location,
      expiresAt: it.expiresAt,
      selected: it.selected,
    }));

    const confirmRes = await ctx.app.request(
      `/api/v1/intake-drafts/${draft.id}/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ items: confirmItems }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const confirmOut = (await confirmRes.json()) as ConfirmIntakeDraftOutput;
    expect(confirmOut.alreadyConfirmed).toBe(false);
    expect(confirmOut.reconciledShoppingItems).toHaveLength(1);
    expect(confirmOut.reconciledShoppingItems?.[0]?.name).toBe("西红柿");
    expect(confirmOut.reconciledShoppingItems?.[0]?.status).toBe("purchased");
    expect(confirmOut.reconciledShoppingItems?.[0]?.linkedDraftId).toBe(draft.id);

    // Idempotent second confirm returns same reconciled items without duplicating
    const confirmRes2 = await ctx.app.request(
      `/api/v1/intake-drafts/${draft.id}/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ items: confirmItems }),
      },
    );
    const confirmOut2 = (await confirmRes2.json()) as ConfirmIntakeDraftOutput;
    expect(confirmOut2.alreadyConfirmed).toBe(true);
    expect(confirmOut2.reconciledShoppingItems).toHaveLength(1);

    // Only 鲜牛奶 remains pending; 西红柿 can be restored to pending
    const pendingNow = (await (
      await ctx.app.request("/api/v1/shopping-list?status=pending", {
        headers: { cookie },
      })
    ).json()) as { items: ShoppingListItem[] };
    expect(pendingNow.items.map((i) => i.name)).toEqual(["鲜牛奶"]);

    const tomatoShopId = confirmOut.reconciledShoppingItems![0]!.id;
    const restoreRes = await ctx.app.request(
      `/api/v1/shopping-list/${tomatoShopId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ status: "pending" }),
      },
    );
    expect(restoreRes.status).toBe(200);
    const { item: restored } = (await restoreRes.json()) as {
      item: ShoppingListItem;
    };
    expect(restored.status).toBe("pending");
    expect(restored.linkedDraftId).toBeNull();
  });
});
