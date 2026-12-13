import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ConfirmIntakeDraftOutput,
  IntakeDraft,
  InventoryItem,
  PurgeReceiptsOutput,
  ReceiptStorageStats,
} from "@agent-meal/protocol";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";
import {
  createAuthenticatedServer,
  type AuthenticatedTestServer,
} from "./helpers/auth-client.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

async function bootTestServer(vision?: FakeVisionIntakeProvider): Promise<{
  ctx: AuthenticatedTestServer;
  vision: FakeVisionIntakeProvider;
  dataDir: string;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-intake-"));
  const provider = vision ?? new FakeVisionIntakeProvider();
  const ctx = await createAuthenticatedServer({
    dataDir: dir,
    visionProvider: provider,
    clock: new FakeClock("2026-12-06T08:00:00.000Z"),
    ids: new SequentialIdGenerator(),
  });
  cleanups.push(() => {
    ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ctx, vision: provider, dataDir: ctx.dataDir };
}

function buildImageForm(bytes: Uint8Array, sourceType = "receipt_photo"): FormData {
  const form = new FormData();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  form.append("file", new File([copy], "receipt.jpg", { type: "image/jpeg" }));
  form.append("sourceType", sourceType);
  return form;
}

describe("E2E Intake Draft flows", () => {
  it("E2E-INTAKE-DRAFT: uploads receipt, reviews/edits draft, confirms per batch, writes audit events", async () => {
    const { ctx } = await bootTestServer();

    const uploadRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES),
    });
    expect(uploadRes.status).toBe(201);
    const { draft } = (await uploadRes.json()) as { draft: IntakeDraft };
    expect(draft.status).toBe("pending_review");
    expect(draft.items).toHaveLength(3);

    // Inventory MUST still be empty before user confirmation
    const preInvRes = await ctx.request("/api/v1/inventory");
    const preInv = (await preInvRes.json()) as { items: InventoryItem[] };
    expect(preInv.items).toHaveLength(0);

    // User unchecks non-food "购物袋" and adjusts "鸡蛋" quantity from 12 to 10
    const confirmPayload = {
      items: draft.items.map((item) => ({
        id: item.id,
        name: item.name,
        category: item.category,
        quantity: item.name === "鸡蛋" ? 10 : item.quantity,
        unit: item.unit,
        location: item.location,
        expiresAt: item.expiresAt,
        selected: item.name !== "购物袋",
      })),
    };

    const confirmRes = await ctx.request(
      `/api/v1/intake-drafts/${draft.id}/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirmPayload),
      },
    );
    expect(confirmRes.status).toBe(200);
    const confirmed = (await confirmRes.json()) as ConfirmIntakeDraftOutput;
    expect(confirmed.alreadyConfirmed).toBe(false);
    expect(confirmed.draft.status).toBe("confirmed");
    expect(confirmed.createdItems).toHaveLength(2);
    expect(
      confirmed.createdItems.find((i) => i.name === "鸡蛋")?.quantity,
    ).toBe(10);

    const postInvRes = await ctx.request("/api/v1/inventory");
    const postInv = (await postInvRes.json()) as { items: InventoryItem[] };
    expect(postInv.items).toHaveLength(2);
    expect(postInv.items.every((i) => i.sourceDraftId === draft.id)).toBe(true);

    const audits = ctx.auditRepo.listRecent(10);
    expect(audits.some((a) => a.eventType === "intake_draft.created")).toBe(true);
    expect(audits.some((a) => a.eventType === "intake_draft.confirmed")).toBe(true);
  });

  it("E2E-INTAKE-IDEMPOTENCY: confirming the same draft twice applies once without duplicating stock", async () => {
    const { ctx } = await bootTestServer();

    const uploadRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES),
    });
    const { draft } = (await uploadRes.json()) as { draft: IntakeDraft };

    const confirmPayload = {
      items: draft.items.map((item) => ({
        id: item.id,
        name: item.name,
        category: item.category,
        quantity: item.quantity,
        unit: item.unit,
        location: item.location,
        expiresAt: item.expiresAt,
        selected: item.isFood,
      })),
    };

    const first = (await (
      await ctx.request(`/api/v1/intake-drafts/${draft.id}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirmPayload),
      })
    ).json()) as ConfirmIntakeDraftOutput;

    const second = (await (
      await ctx.request(`/api/v1/intake-drafts/${draft.id}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirmPayload),
      })
    ).json()) as ConfirmIntakeDraftOutput;

    expect(first.alreadyConfirmed).toBe(false);
    expect(second.alreadyConfirmed).toBe(true);
    expect(second.createdItems.map((i) => i.id)).toEqual(
      first.createdItems.map((i) => i.id),
    );

    const invRes = await ctx.request("/api/v1/inventory");
    const inv = (await invRes.json()) as { items: InventoryItem[] };
    expect(inv.items).toHaveLength(2);
  });

  it("E2E-INTAKE-FAILSAFE: marks draft failed and keeps inventory untouched on invalid VLM output or timeout", async () => {
    const { ctx, vision } = await bootTestServer();

    // Case 1: invalid schema output
    vision.setHandler(() => ({ notItems: 123 }));
    const badRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES, "app_order_screenshot"),
    });
    expect(badRes.status).toBe(502);
    const badBody = (await badRes.json()) as {
      error: { code: string; retryable: boolean; details?: { draftId?: string } };
    };
    expect(badBody.error.code).toBe("VLM_EXTRACTION_FAILED");
    expect(badBody.error.retryable).toBe(true);
    expect(badBody.error.details?.draftId).toBeTruthy();

    const failedDraftRes = await ctx.request(
      `/api/v1/intake-drafts/${badBody.error.details!.draftId}`,
    );
    const failedDraftBody = (await failedDraftRes.json()) as {
      draft: IntakeDraft;
    };
    expect(failedDraftBody.draft.status).toBe("failed");

    // Case 2: provider timeout
    vision.setHandler(() => {
      throw new Error("Upstream request timed out after 30000ms");
    });
    const timeoutRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES),
    });
    expect(timeoutRes.status).toBe(502);
    const timeoutBody = (await timeoutRes.json()) as {
      error: { code: string; retryable: boolean };
    };
    expect(timeoutBody.error.code).toBe("VLM_TIMEOUT");
    expect(timeoutBody.error.retryable).toBe(true);

    const invRes = await ctx.request("/api/v1/inventory");
    const inv = (await invRes.json()) as { items: InventoryItem[] };
    expect(inv.items).toHaveLength(0);
  });

  it("E2E-RECEIPT-PURGE: protects pending_review images, physically deletes confirmed receipt images, preserves inventory, and is idempotent", async () => {
    const { ctx, dataDir } = await bootTestServer();

    // 1. Upload draft A (will be confirmed) and draft B (stays pending_review)
    const upA = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES),
    });
    const { draft: draftA } = (await upA.json()) as { draft: IntakeDraft };

    const upB = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(Uint8Array.from([...SAMPLE_JPEG_BYTES, 0xff, 0xd9])),
    });
    const { draft: draftB } = (await upB.json()) as { draft: IntakeDraft };

    // Confirm only draftA
    await ctx.request(`/api/v1/intake-drafts/${draftA.id}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: draftA.items.map((item) => ({
          id: item.id,
          name: item.name,
          category: item.category,
          quantity: item.quantity,
          unit: item.unit,
          location: item.location,
          expiresAt: item.expiresAt,
          selected: item.isFood,
        })),
      }),
    });

    const statsBefore = (await (
      await ctx.request("/api/v1/privacy/receipts")
    ).json()) as { stats: ReceiptStorageStats };
    expect(statsBefore.stats.unpurgedCount).toBe(2);
    expect(statsBefore.stats.purgeableCount).toBe(1);
    expect(statsBefore.stats.purgedCount).toBe(0);

    const receiptsDir = path.join(dataDir, "receipts", "2026-12");
    expect(fs.existsSync(path.join(receiptsDir, `${draftA.receiptImageId}.jpg`))).toBe(true);
    expect(fs.existsSync(path.join(receiptsDir, `${draftB.receiptImageId}.jpg`))).toBe(true);

    // Purge confirmed receipt images
    const purge1 = (await (
      await ctx.request("/api/v1/privacy/receipts/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeFailed: true }),
      })
    ).json()) as PurgeReceiptsOutput;
    expect(purge1.purgedCount).toBe(1);
    expect(purge1.freedBytes).toBeGreaterThan(0);
    expect(purge1.remainingCount).toBe(1);

    // Confirmed receipt image deleted on disk; pending_review image untouched
    expect(fs.existsSync(path.join(receiptsDir, `${draftA.receiptImageId}.jpg`))).toBe(false);
    expect(fs.existsSync(path.join(receiptsDir, `${draftB.receiptImageId}.jpg`))).toBe(true);

    // Inventory & audit intact
    const inv = (await (await ctx.request("/api/v1/inventory")).json()) as {
      items: InventoryItem[];
    };
    expect(inv.items).toHaveLength(2);
    expect(
      ctx.auditRepo
        .listRecent(10)
        .some((e) => e.eventType === "receipt_images.purged"),
    ).toBe(true);

    // Idempotent second purge
    const purge2 = (await (
      await ctx.request("/api/v1/privacy/receipts/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeFailed: true }),
      })
    ).json()) as PurgeReceiptsOutput;
    expect(purge2.purgedCount).toBe(0);
    expect(purge2.remainingCount).toBe(1);
  });

  it("E2E-INTAKE-MULTI-IMAGE: merges up to 4 segmented receipt images into one draft, protects all images while pending, purges all after confirm, and rejects >4 images", async () => {
    let seenImageCount = 0;
    const vision = new FakeVisionIntakeProvider((input) => {
      seenImageCount = input.images?.length ?? 1;
      return {
        purchasedAt: "2026-12-09T09:00:00.000Z",
        items: [
          {
            rawText: "上段 鲜土鸡蛋 12枚",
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
            rawText: "中段 猪排骨 500g",
            name: "猪排骨",
            category: "meat",
            quantity: 500,
            unit: "g",
            location: "freezer",
            estimatedShelfLifeDays: 30,
            confidence: 0.94,
            isFood: true,
          },
          {
            rawText: "下段 环保购物袋",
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
      };
    });

    const { ctx, dataDir } = await bootTestServer(vision);

    const img1 = Uint8Array.from([...SAMPLE_JPEG_BYTES, 0x01, 0xff, 0xd9]);
    const img2 = Uint8Array.from([...SAMPLE_JPEG_BYTES, 0x02, 0xff, 0xd9]);
    const img3 = Uint8Array.from([...SAMPLE_JPEG_BYTES, 0x03, 0xff, 0xd9]);

    // 1. Upload 3 segmented images in one request
    const multiForm = new FormData();
    multiForm.append("files", new File([img1], "part1.jpg", { type: "image/jpeg" }));
    multiForm.append("files", new File([img2], "part2.jpg", { type: "image/jpeg" }));
    multiForm.append("files", new File([img3], "part3.jpg", { type: "image/jpeg" }));
    multiForm.set("sourceType", "receipt_photo");

    const uploadRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: multiForm,
    });
    expect(uploadRes.status).toBe(201);
    const { draft } = (await uploadRes.json()) as { draft: IntakeDraft };
    expect(seenImageCount).toBe(3);
    expect(draft.status).toBe("pending_review");
    expect(draft.receiptImageIds).toHaveLength(3);
    expect(draft.receiptImageId).toBe(draft.receiptImageIds![0]);

    const receiptsDir = path.join(dataDir, "receipts", "2026-12");
    for (const imgId of draft.receiptImageIds!) {
      expect(fs.existsSync(path.join(receiptsDir, `${imgId}.jpg`))).toBe(true);
    }

    // 2. Uploading >4 images is rejected cleanly with 400
    const tooManyForm = new FormData();
    for (let i = 0; i < 5; i += 1) {
      tooManyForm.append(
        "files",
        new File([Uint8Array.from([...SAMPLE_JPEG_BYTES, i, 0xff, 0xd9])], `p${i}.jpg`, {
          type: "image/jpeg",
        }),
      );
    }
    const tooManyRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: tooManyForm,
    });
    expect(tooManyRes.status).toBe(400);

    // 3. While pending_review, ALL 3 segmented images are protected from purge
    const statsPending = (await (
      await ctx.request("/api/v1/privacy/receipts")
    ).json()) as { stats: ReceiptStorageStats };
    expect(statsPending.stats.unpurgedCount).toBe(3);
    expect(statsPending.stats.purgeableCount).toBe(0);

    const purgePending = (await (
      await ctx.request("/api/v1/privacy/receipts/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeFailed: true }),
      })
    ).json()) as PurgeReceiptsOutput;
    expect(purgePending.purgedCount).toBe(0);
    expect(purgePending.remainingCount).toBe(3);

    // 4. Confirm the merged draft -> creates inventory items and makes all 3 images purgeable
    const confirmRes = await ctx.request(`/api/v1/intake-drafts/${draft.id}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: draft.items.map((item) => ({
          id: item.id,
          name: item.name,
          category: item.category,
          quantity: item.quantity,
          unit: item.unit,
          location: item.location,
          expiresAt: item.expiresAt,
          selected: item.isFood,
        })),
      }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmed = (await confirmRes.json()) as ConfirmIntakeDraftOutput;
    expect(confirmed.createdItems).toHaveLength(2);

    const statsConfirmed = (await (
      await ctx.request("/api/v1/privacy/receipts")
    ).json()) as { stats: ReceiptStorageStats };
    expect(statsConfirmed.stats.purgeableCount).toBe(3);

    const purgeConfirmed = (await (
      await ctx.request("/api/v1/privacy/receipts/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeFailed: true }),
      })
    ).json()) as PurgeReceiptsOutput;
    expect(purgeConfirmed.purgedCount).toBe(3);
    expect(purgeConfirmed.remainingCount).toBe(0);
    for (const imgId of draft.receiptImageIds!) {
      expect(fs.existsSync(path.join(receiptsDir, `${imgId}.jpg`))).toBe(false);
    }
  });
});
