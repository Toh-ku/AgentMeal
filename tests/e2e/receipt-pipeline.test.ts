import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ConfirmIntakeDraftOutput,
  DraftCorrectionDiff,
  IntakeDraft,
  ReceiptStorageStats,
  UserModelStatusView,
} from "@agent-meal/protocol";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SequentialIdGenerator,
} from "@agent-meal/fakes";
import {
  createAuthenticatedServer,
  type AuthenticatedTestServer,
} from "./helpers/auth-client.js";
import { buildReceiptFormData } from "./helpers/receipt-form.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

/**
 * Builds a minimal valid PNG binary with an explicit IHDR width and height
 * (parsed by pure-TS ImageQualityGateOp without external image libraries).
 */
function makePngBytes(width: number, height: number, tag = ""): Uint8Array {
  const tagBytes = Buffer.from(tag, "utf8");
  const buf = new Uint8Array(29 + tagBytes.byteLength);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  buf.set([8, 2, 0, 0, 0], 24);
  if (tagBytes.byteLength > 0) {
    buf.set(tagBytes, 29);
  }
  return buf;
}

async function bootTestServer(vision: FakeVisionIntakeProvider): Promise<{
  ctx: AuthenticatedTestServer;
  dataDir: string;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-pipeline-"));
  const ctx = await createAuthenticatedServer({
    dataDir: dir,
    visionProvider: vision,
    clock: new FakeClock("2026-12-06T08:00:00.000Z"),
    ids: new SequentialIdGenerator(),
  });
  cleanups.push(() => {
    ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ctx, dataDir: ctx.dataDir };
}

async function getDailyVisionUsed(
  ctx: AuthenticatedTestServer,
): Promise<number> {
  const res = await ctx.request("/api/v1/settings/provider");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { settings: UserModelStatusView };
  return body.settings.quota.dailyVisionUsed;
}

function buildMultiPngForm(files: ReadonlyArray<{ bytes: Uint8Array; name: string }>): FormData {
  const form = new FormData();
  for (const file of files) {
    const copy = new Uint8Array(file.bytes.byteLength);
    copy.set(file.bytes);
    form.append("files", new File([copy], file.name, { type: "image/png" }));
  }
  form.set("sourceType", "receipt_photo");
  return form;
}

describe("E2E Receipt Pipeline (ADR 0032 & ADR 0033)", () => {
  it("E2E-RECEIPT-PIPELINE-OPERATORS: enforces quality gate, batch dedup, stage-2/3 operators, audit redaction, and cache-hit quota refund", async () => {
    let vlmCalls = 0;
    const seenImageCounts: number[] = [];

    const FAKE_PHONE = "13812345678";
    const FAKE_ORDER_SERIAL = "ORD20261206998877";
    const FAKE_ADDRESS = "北京市朝阳区建国路88号3号楼502室";

    const vision = new FakeVisionIntakeProvider((input) => {
      vlmCalls += 1;
      seenImageCounts.push(input.images?.length ?? 1);
      return {
        purchasedAt: "2026-12-06T07:45:00.000Z",
        items: [
          // 1. Valid food item with embedded PII + promo prefix + composite spec 950ml*2 (VLM mistakenly outputs 950 ml)
          {
            rawText: `【限时特惠】山姆低温鲜牛奶 950ml*2 会员${FAKE_PHONE} 订单号:${FAKE_ORDER_SERIAL} 收货地址:${FAKE_ADDRESS}`,
            name: "【限时特惠】山姆低温鲜牛奶",
            category: "egg_dairy",
            quantity: 950,
            unit: "ml",
            location: "fridge",
            estimatedShelfLifeDays: 7,
            confidence: 0.94,
            isFood: true,
          },
          // 2a. Primary food item near image boundary
          {
            rawText: "上段 鲜土鸡蛋 12枚",
            name: "鲜土鸡蛋",
            category: "egg_dairy",
            quantity: 12,
            unit: "个",
            location: "fridge",
            estimatedShelfLifeDays: 21,
            confidence: 0.96,
            isFood: true,
          },
          // 2b. Overlap duplicate food item across image boundary (same food + spec -> merged)
          {
            rawText: "下段 鲜土鸡蛋 12枚",
            name: "鲜土鸡蛋",
            category: "egg_dairy",
            quantity: 12,
            unit: "个",
            location: "fridge",
            estimatedShelfLifeDays: 21,
            confidence: 0.84,
            isFood: true,
          },
          // 3. Non-food item where VLM mistakenly marks isFood: true -> rule-filtered
          {
            rawText: "大号环保购物袋 1个",
            name: "大号购物袋",
            category: "other",
            quantity: 1,
            unit: "个",
            location: "pantry",
            estimatedShelfLifeDays: null,
            confidence: 0.92,
            isFood: true,
          },
          // 4. Allergen food item matching user allergen "花生"
          {
            rawText: "压榨浓香花生油 900ml",
            name: "压榨浓香花生油",
            category: "condiment",
            quantity: 900,
            unit: "ml",
            location: "pantry",
            estimatedShelfLifeDays: 365,
            confidence: 0.95,
            isFood: true,
          },
          // 5. Partially malformed item (missing name/invalid quantity/unknown location, valid rawText -> rescued)
          {
            rawText: "有机小油菜",
            name: "",
            quantity: "invalid_qty",
            location: "unknown_shelf",
          },
          // 6. Totally corrupted item -> dropped
          {},
        ],
      };
    });

    const { ctx, dataDir } = await bootTestServer(vision);

    // Set user allergens via PUT /api/v1/profile
    const profileRes = await ctx.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allergens: ["花生", "虾"] }),
    });
    expect(profileRes.status).toBe(200);

    // (a) Bad image rejection: valid-header tiny 16x16 PNG -> 400 VALIDATION_ERROR,
    // 0 VLM calls, 0 vision quota consumed, 0 receipt files written on disk
    const tinyPng = makePngBytes(16, 16, "too-small");
    const badRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildReceiptFormData(tinyPng, {
        fileName: "tiny.png",
        mimeType: "image/png",
        sourceType: "receipt_photo",
      }),
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as {
      error: { code: string; message: string };
    };
    expect(badBody.error.code).toBe("VALIDATION_ERROR");
    expect(vlmCalls).toBe(0);
    expect(await getDailyVisionUsed(ctx)).toBe(0);

    const storageAfterReject = (await (
      await ctx.request("/api/v1/privacy/receipts")
    ).json()) as { stats: ReceiptStorageStats };
    expect(storageAfterReject.stats.unpurgedCount).toBe(0);
    const receiptsRoot = path.join(dataDir, "receipts");
    expect(fs.existsSync(receiptsRoot)).toBe(false);

    // (b) Multi-image upload with same-batch duplicate (#1 === #2) + distinct #3
    const imgA = makePngBytes(800, 1200, "segment-a");
    const imgB = makePngBytes(800, 1200, "segment-b");

    const uploadRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildMultiPngForm([
        { bytes: imgA, name: "part1.png" },
        { bytes: imgA, name: "part1-dup.png" },
        { bytes: imgB, name: "part2.png" },
      ]),
    });
    expect(uploadRes.status).toBe(201);
    const { draft } = (await uploadRes.json()) as { draft: IntakeDraft };

    // VLM called once with 2 deduplicated images
    expect(vlmCalls).toBe(1);
    expect(seenImageCounts).toEqual([2]);
    expect(draft.status).toBe("pending_review");
    expect(draft.cacheHit).toBe(false);
    expect(draft.receiptImageIds).toHaveLength(2);
    expect(draft.items).toHaveLength(5);

    // Zero PII anywhere in the returned draft
    const serializedDraft = JSON.stringify(draft);
    expect(serializedDraft).not.toContain(FAKE_PHONE);
    expect(serializedDraft).not.toContain(FAKE_ORDER_SERIAL);
    expect(serializedDraft).not.toContain("建国路88号");

    // Milk item: PII stripped, promo prefix cleaned, composite spec fixed to 1900 ml
    const milkItem = draft.items.find(
      (i) => i.canonicalName === "牛奶" || i.name.includes("牛奶"),
    );
    expect(milkItem).toBeDefined();
    expect(milkItem!.name).not.toContain("限时特惠");
    expect(milkItem!.quantity).toBe(1900);
    expect(milkItem!.unit).toBe("ml");
    expect(milkItem!.operatorNotes).toContain("pii_scrubbed");
    expect(milkItem!.operatorNotes).toContain("unit_quantity_crosscheck_adjusted");

    // Overlap duplicate egg item merged into 1 entry
    const eggItems = draft.items.filter(
      (i) => i.canonicalName === "鸡蛋" || i.name.includes("鸡蛋"),
    );
    expect(eggItems).toHaveLength(1);
    expect(eggItems[0]!.confidence).toBe(0.96);
    expect(eggItems[0]!.operatorNotes).toContain("merged_overlap_duplicate");

    // Non-food item rule-filtered to isFood: false, selected: false
    const bagItem = draft.items.find((i) => i.name.includes("购物袋"));
    expect(bagItem).toBeDefined();
    expect(bagItem!.isFood).toBe(false);
    expect(bagItem!.selected).toBe(false);
    expect(bagItem!.operatorNotes).toContain("non_food_rule_filtered");

    // Allergen item flagged with allergenWarnings (kept for human review, not silently dropped)
    const peanutOilItem = draft.items.find((i) => i.name.includes("花生油"));
    expect(peanutOilItem).toBeDefined();
    expect(peanutOilItem!.allergenWarnings?.length).toBeGreaterThan(0);
    expect(
      peanutOilItem!.allergenWarnings?.some((w) => w.includes("花生")),
    ).toBe(true);
    expect(peanutOilItem!.operatorNotes).toContain("allergen_flagged");

    // Partially malformed item rescued with repaired_from_malformed_item
    const rescuedItem = draft.items.find((i) =>
      i.operatorNotes?.includes("repaired_from_malformed_item"),
    );
    expect(rescuedItem).toBeDefined();
    expect(rescuedItem!.rawText).toContain("油菜");
    expect(rescuedItem!.location).toBe("fridge");
    expect(rescuedItem!.confidence).toBeLessThanOrEqual(0.4);

    // Pipeline summary persisted & returned by GET /api/v1/intake-drafts/:id
    expect(draft.pipelineSummary).toBeDefined();
    expect(draft.pipelineSummary!.inputImageCount).toBe(3);
    expect(draft.pipelineSummary!.dedupedImageCount).toBe(2);
    expect(draft.pipelineSummary!.droppedItemCount).toBe(1);
    expect(draft.pipelineSummary!.cacheHit).toBe(false);
    expect(draft.pipelineSummary!.reusedFromDraftId).toBeNull();

    const getRes = await ctx.request(`/api/v1/intake-drafts/${draft.id}`);
    expect(getRes.status).toBe(200);
    const { draft: fetchedDraft } = (await getRes.json()) as {
      draft: IntakeDraft;
    };
    expect(fetchedDraft.pipelineSummary).toEqual(draft.pipelineSummary);
    expect(fetchedDraft.cacheHit).toBe(false);

    // Audit event intake_draft.pipeline_executed recorded & sanitized (zero PII)
    const audits = ctx.auditRepo.listRecent(20);
    const pipelineAudit = audits.find(
      (a) =>
        a.eventType === "intake_draft.pipeline_executed" &&
        a.entityId === draft.id,
    );
    expect(pipelineAudit).toBeDefined();
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain(FAKE_PHONE);
    expect(serializedAudits).not.toContain(FAKE_ORDER_SERIAL);
    expect(serializedAudits).not.toContain("建国路88号");

    // Vision quota consumed = 1
    expect(await getDailyVisionUsed(ctx)).toBe(1);

    // (c) Cache hit + vision quota refund: upload the exact same image set a second time
    const cacheUploadRes = await ctx.request(
      "/api/v1/intake-drafts/from-image",
      {
        method: "POST",
        body: buildMultiPngForm([
          { bytes: imgA, name: "part1.png" },
          { bytes: imgA, name: "part1-dup.png" },
          { bytes: imgB, name: "part2.png" },
        ]),
      },
    );
    expect(cacheUploadRes.status).toBe(201);
    const { draft: draft2 } = (await cacheUploadRes.json()) as {
      draft: IntakeDraft;
    };
    expect(draft2.status).toBe("pending_review");
    expect(draft2.cacheHit).toBe(true);
    expect(draft2.duplicateOfDraftId).toBe(draft.id);
    expect(draft2.pipelineSummary?.cacheHit).toBe(true);
    expect(draft2.pipelineSummary?.reusedFromDraftId).toBe(draft.id);

    // VLM call count did NOT increment & daily vision quota stayed at 1 (refunded)
    expect(vlmCalls).toBe(1);
    expect(await getDailyVisionUsed(ctx)).toBe(1);
  });

  it("E2E-RECEIPT-CORRECTION-DIFF-AND-EVAL: records exact user correction diff on confirm and stays idempotent on repeat confirm", async () => {
    const vision = new FakeVisionIntakeProvider(() => ({
      purchasedAt: "2026-12-06T07:30:00.000Z",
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
    }));

    const { ctx } = await bootTestServer(vision);

    const img = makePngBytes(640, 960, "correction-diff-receipt");
    const uploadRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildReceiptFormData(img, {
        fileName: "receipt.png",
        mimeType: "image/png",
        sourceType: "receipt_photo",
      }),
    });
    expect(uploadRes.status).toBe(201);
    const { draft } = (await uploadRes.json()) as { draft: IntakeDraft };
    expect(draft.items).toHaveLength(3);

    const eggItem = draft.items.find((i) => i.name.includes("鸡蛋"))!;
    const tomatoItem = draft.items.find((i) => i.name.includes("西红柿"))!;
    const bagItem = draft.items.find((i) => i.name.includes("购物袋"))!;
    expect(eggItem.selected).toBe(true);
    expect(tomatoItem.selected).toBe(true);
    expect(bagItem.selected).toBe(false);

    // Modify 1 item's name & quantity, uncheck 1 food item, leave non-food item unchanged
    const confirmPayload = {
      items: draft.items.map((item) => {
        if (item.id === eggItem.id) {
          return {
            id: item.id,
            name: "散养土鸡蛋",
            category: item.category,
            quantity: 10,
            unit: item.unit,
            location: item.location,
            expiresAt: item.expiresAt,
            selected: true,
          };
        }
        if (item.id === tomatoItem.id) {
          return {
            id: item.id,
            name: item.name,
            category: item.category,
            quantity: item.quantity,
            unit: item.unit,
            location: item.location,
            expiresAt: item.expiresAt,
            selected: false,
          };
        }
        return {
          id: item.id,
          name: item.name,
          category: item.category,
          quantity: item.quantity,
          unit: item.unit,
          location: item.location,
          expiresAt: item.expiresAt,
          selected: item.selected,
        };
      }),
    };

    const confirmRes1 = await ctx.request(
      `/api/v1/intake-drafts/${draft.id}/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirmPayload),
      },
    );
    expect(confirmRes1.status).toBe(200);
    const confirmed1 = (await confirmRes1.json()) as ConfirmIntakeDraftOutput;
    expect(confirmed1.alreadyConfirmed).toBe(false);
    expect(confirmed1.createdItems).toHaveLength(1);
    expect(confirmed1.createdItems[0]!.name).toBe("散养土鸡蛋");
    expect(confirmed1.createdItems[0]!.quantity).toBe(10);

    // Verify intake_draft.user_corrections audit event payload
    const correctionAudits1 = ctx.auditRepo
      .listRecent(50)
      .filter(
        (a) =>
          a.eventType === "intake_draft.user_corrections" &&
          a.entityId === draft.id,
      );
    expect(correctionAudits1).toHaveLength(1);
    const payload = correctionAudits1[0]!.payload as DraftCorrectionDiff & {
      draftId: string;
    };
    expect(payload.draftId).toBe(draft.id);
    expect(payload.totalItems).toBe(3);
    expect(payload.modifiedItems).toBe(2);
    expect(payload.editRate).toBe(0.6667);
    expect(payload.unselectedCount).toBe(1);
    expect(payload.reselectedCount).toBe(0);
    expect(payload.addedItemCount).toBe(0);
    expect(payload.fieldEdits).toEqual({
      name: 1,
      category: 0,
      quantity: 1,
      unit: 0,
      location: 0,
      expiresAt: 0,
    });

    // Confirm the SAME draft a second time -> idempotent, no duplicate correction audit event
    const confirmRes2 = await ctx.request(
      `/api/v1/intake-drafts/${draft.id}/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirmPayload),
      },
    );
    expect(confirmRes2.status).toBe(200);
    const confirmed2 = (await confirmRes2.json()) as ConfirmIntakeDraftOutput;
    expect(confirmed2.alreadyConfirmed).toBe(true);

    const correctionAudits2 = ctx.auditRepo
      .listRecent(50)
      .filter(
        (a) =>
          a.eventType === "intake_draft.user_corrections" &&
          a.entityId === draft.id,
      );
    expect(correctionAudits2).toHaveLength(1);
  });
});
