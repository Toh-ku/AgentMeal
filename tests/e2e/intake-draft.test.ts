import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfirmIntakeDraftOutput, IntakeDraft, InventoryItem } from "@agent-meal/protocol";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";
import { createServerApp, type ServerAppContext } from "@agent-meal/server";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function bootTestServer(vision?: FakeVisionIntakeProvider): {
  ctx: ServerAppContext;
  vision: FakeVisionIntakeProvider;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-intake-"));
  const provider = vision ?? new FakeVisionIntakeProvider();
  const ctx = createServerApp({
    dataDir: dir,
    visionProvider: provider,
    clock: new FakeClock("2026-12-06T08:00:00.000Z"),
    ids: new SequentialIdGenerator(),
  });
  cleanups.push(() => {
    ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ctx, vision: provider };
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
    const { ctx } = bootTestServer();

    const uploadRes = await ctx.app.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES),
    });
    expect(uploadRes.status).toBe(201);
    const { draft } = (await uploadRes.json()) as { draft: IntakeDraft };
    expect(draft.status).toBe("pending_review");
    expect(draft.items).toHaveLength(3);

    // Inventory MUST still be empty before user confirmation
    const preInvRes = await ctx.app.request("/api/v1/inventory");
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

    const confirmRes = await ctx.app.request(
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

    const postInvRes = await ctx.app.request("/api/v1/inventory");
    const postInv = (await postInvRes.json()) as { items: InventoryItem[] };
    expect(postInv.items).toHaveLength(2);
    expect(postInv.items.every((i) => i.sourceDraftId === draft.id)).toBe(true);

    const audits = ctx.auditRepo.listRecent(10);
    expect(audits.some((a) => a.eventType === "intake_draft.created")).toBe(true);
    expect(audits.some((a) => a.eventType === "intake_draft.confirmed")).toBe(true);
  });

  it("E2E-INTAKE-IDEMPOTENCY: confirming the same draft twice applies once without duplicating stock", async () => {
    const { ctx } = bootTestServer();

    const uploadRes = await ctx.app.request("/api/v1/intake-drafts/from-image", {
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
      await ctx.app.request(`/api/v1/intake-drafts/${draft.id}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirmPayload),
      })
    ).json()) as ConfirmIntakeDraftOutput;

    const second = (await (
      await ctx.app.request(`/api/v1/intake-drafts/${draft.id}/confirm`, {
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

    const invRes = await ctx.app.request("/api/v1/inventory");
    const inv = (await invRes.json()) as { items: InventoryItem[] };
    expect(inv.items).toHaveLength(2);
  });

  it("E2E-INTAKE-FAILSAFE: marks draft failed and keeps inventory untouched on invalid VLM output or timeout", async () => {
    const { ctx, vision } = bootTestServer();

    // Case 1: invalid schema output
    vision.setHandler(() => ({ notItems: 123 }));
    const badRes = await ctx.app.request("/api/v1/intake-drafts/from-image", {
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

    const failedDraftRes = await ctx.app.request(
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
    const timeoutRes = await ctx.app.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: buildImageForm(SAMPLE_JPEG_BYTES),
    });
    expect(timeoutRes.status).toBe(502);
    const timeoutBody = (await timeoutRes.json()) as {
      error: { code: string; retryable: boolean };
    };
    expect(timeoutBody.error.code).toBe("VLM_TIMEOUT");
    expect(timeoutBody.error.retryable).toBe(true);

    const invRes = await ctx.app.request("/api/v1/inventory");
    const inv = (await invRes.json()) as { items: InventoryItem[] };
    expect(inv.items).toHaveLength(0);
  });
});
