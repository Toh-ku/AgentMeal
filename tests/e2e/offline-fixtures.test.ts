import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ConfirmIntakeDraftOutput,
  Conversation,
  IntakeDraft,
  InventoryItem,
} from "@agent-meal/protocol";
import {
  createFakePiStreamFn,
  type ScriptedAssistantTurn,
} from "@agent-meal/adapters";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  OFFLINE_ALLERGEN_RECEIPT_FIXTURE,
  OFFLINE_APP_ORDER_SCREENSHOT_FIXTURE,
  OFFLINE_DIRTY_COERCION_FIXTURE,
  OFFLINE_SUPERMARKET_WEIGHTED_FIXTURE,
  SAMPLE_JPEG_BYTES,
  SAMPLE_PNG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";
import { createAuthenticatedServer } from "./helpers/auth-client.js";
import { buildReceiptFormData } from "./helpers/receipt-form.js";
import { parseSseEvents } from "./helpers/sse.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function buildImageForm(
  bytes: Uint8Array,
  sourceType: "receipt_photo" | "app_order_screenshot" = "receipt_photo",
  mimeType: "image/jpeg" | "image/png" = "image/jpeg",
): FormData {
  return buildReceiptFormData(bytes, {
    fileName: mimeType === "image/png" ? "order.png" : "receipt.jpg",
    mimeType,
    sourceType,
  });
}

describe("E2E-OFFLINE-FIXTURES", () => {
  it("processes sanitized supermarket, app order, and dirty coercion fixtures offline with PII redaction", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-offline-fx-"));
    const vision = new FakeVisionIntakeProvider();
    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      visionProvider: vision,
      clock: new FakeClock("2026-12-06T12:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 1. Supermarket weighted produce receipt with embedded fake phone number
    vision.setHandler(() => OFFLINE_SUPERMARKET_WEIGHTED_FIXTURE);
    const superRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES, "receipt_photo", "image/jpeg"),
    });
    expect(superRes.status).toBe(201);
    const { draft: superDraft } = (await superRes.json()) as {
      draft: IntakeDraft;
    };
    expect(superDraft.items).toHaveLength(4);
    // Embedded fake phone number MUST be redacted out of rawText
    expect(JSON.stringify(superDraft)).not.toContain("13900001111");
    expect(
      superDraft.items.find((i) => i.name === "购物袋")?.selected,
    ).toBe(false);

    const confirmSuper = (await (
      await ctx.request(`/api/v1/intake-drafts/${superDraft.id}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          items: superDraft.items.map((i) => ({
            id: i.id,
            name: i.name,
            category: i.category,
            quantity: i.quantity,
            unit: i.unit,
            location: i.location,
            expiresAt: i.expiresAt,
            selected: i.selected,
          })),
        }),
      })
    ).json()) as ConfirmIntakeDraftOutput;
    expect(confirmSuper.createdItems).toHaveLength(3);

    // 2. Grocery App order screenshot (fridge + freezer + pantry + non-food ice pack)
    vision.setHandler(() => OFFLINE_APP_ORDER_SCREENSHOT_FIXTURE);
    const appRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(
        SAMPLE_PNG_BYTES,
        "app_order_screenshot",
        "image/png",
      ),
    });
    expect(appRes.status).toBe(201);
    const { draft: appDraft } = (await appRes.json()) as { draft: IntakeDraft };
    expect(appDraft.items.find((i) => i.name === "冷冻水饺")?.location).toBe(
      "freezer",
    );
    expect(appDraft.items.find((i) => i.name === "挂面")?.location).toBe(
      "pantry",
    );
    expect(appDraft.items.find((i) => i.name === "保温冰袋")?.selected).toBe(
      false,
    );

    // 3. Dirty VLM payload coercion (string numbers, empty date, unknown location fallback)
    vision.setHandler(() => OFFLINE_DIRTY_COERCION_FIXTURE);
    const dirtyRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(
        Uint8Array.from([...SAMPLE_JPEG_BYTES, 0x00]),
        "receipt_photo",
        "image/jpeg",
      ),
    });
    expect(dirtyRes.status).toBe(201);
    const { draft: dirtyDraft } = (await dirtyRes.json()) as {
      draft: IntakeDraft;
    };
    const tofu = dirtyDraft.items.find((i) => i.name === "嫩豆腐");
    expect(tofu?.quantity).toBe(2);
    expect(tofu?.location).toBe("fridge");
    // ADR 0032: ShelfLifeAndLocationEnrichOp fills missing shelf life for tofu (4 days from 2026-12-06T12:00:00.000Z)
    expect(tofu?.expiresAt).toBe("2026-12-10T12:00:00.000Z");
    expect(tofu?.operatorNotes).toContain("shelf_life_enriched");
    expect(dirtyDraft.items.find((i) => i.name === "抽纸")?.selected).toBe(
      false,
    );
  });

  it("blocks agent meal proposals matching offline allergen receipt items", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-offline-alg-"));
    const vision = new FakeVisionIntakeProvider(
      () => OFFLINE_ALLERGEN_RECEIPT_FIXTURE,
    );

    const { streamFn } = createFakePiStreamFn(
      (_, idx): ScriptedAssistantTurn => {
        if (idx === 0) {
          return {
            toolCalls: [
              {
                id: "tc_alg_meal",
                name: "meal_log_propose_record",
                arguments: {
                  mealDate: "2026-12-06T18:00:00.000Z",
                  mealSlot: "dinner",
                  title: "白灼基围虾",
                  usedItems: [
                    { itemId: null, name: "基围虾", quantity: 300, unit: "g" },
                  ],
                },
              },
            ],
          };
        }
        return {
          text: "检测到过敏原风险，已取消含虾方案。",
        };
      },
    );

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      visionProvider: vision,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-06T12:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await ctx.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allergens: ["虾", "花生"] }),
    });

    const draftRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES),
    });
    const { draft } = (await draftRes.json()) as { draft: IntakeDraft };
    await ctx.request(`/api/v1/intake-drafts/${draft.id}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: draft.items.map((i) => ({
          id: i.id,
          name: i.name,
          category: i.category,
          quantity: i.quantity,
          unit: i.unit,
          location: i.location,
          expiresAt: i.expiresAt,
          selected: true,
        })),
      }),
    });

    const inv = (await (await ctx.request("/api/v1/inventory")).json()) as {
      items: InventoryItem[];
    };
    expect(inv.items.some((i) => i.name === "基围虾")).toBe(true);

    const conv = (await (
      await ctx.request("/api/v1/conversations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "过敏原离线回归" }),
      })
    ).json()) as { conversation: Conversation };

    const sseRes = await ctx.request(
      `/api/v1/conversations/${conv.conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "帮我记录白灼基围虾" }),
      },
    );
    const events = parseSseEvents(await sseRes.text());
    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.pendingActions).toHaveLength(0);
    }
    expect(
      ctx.auditRepo
        .listRecent(10)
        .some((a) => a.eventType === "allergen.blocked"),
    ).toBe(true);
  });
});
