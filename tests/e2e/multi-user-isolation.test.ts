import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Conversation,
  IntakeDraft,
  InventoryItem,
  InviteCode,
  UserAccount,
  UserProfile,
} from "@agent-meal/protocol";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { extractCookiePair } from "./helpers/auth-client.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-MULTI-USER-ISOLATION", () => {
  it("physically isolates SQLite databases, receipt images, allergens, inventory, and conversations across users", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-iso-"));
    const ctx = createServerApp({
      dataDir,
      visionProvider: new FakeVisionIntakeProvider(),
      clock: new FakeClock("2026-12-06T10:00:00.000Z"),
      ids: new SequentialIdGenerator(),
      maxActiveTenants: 2,
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // 1. Bootstrap admin & create 2-use invite
    const bootRes = await ctx.app.request("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "admin_iso",
        password: "AdminPassword123!",
      }),
    });
    expect(bootRes.status).toBe(201);
    const adminCookie = extractCookiePair(bootRes);

    const invRes = await ctx.app.request("/api/v1/admin/invites", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: adminCookie,
      },
      body: JSON.stringify({ maxUses: 2, note: "isolation test" }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: InviteCode };

    // 2. Register user A and user B
    const regA = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alice_user",
        password: "AlicePassword123!",
        inviteCode: invite.code,
      }),
    });
    expect(regA.status).toBe(201);
    const cookieA = extractCookiePair(regA);
    const { user: userA } = (await regA.json()) as { user: UserAccount };

    const regB = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "bob_user",
        password: "BobPassword123!",
        inviteCode: invite.code,
      }),
    });
    expect(regB.status).toBe(201);
    const cookieB = extractCookiePair(regB);
    const { user: userB } = (await regB.json()) as { user: UserAccount };

    // 3. User A writes allergens, inventory, receipt draft, and conversation
    await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ allergens: ["花生", "虾"] }),
    });

    const form = new FormData();
    const copy = new Uint8Array(SAMPLE_JPEG_BYTES.byteLength);
    copy.set(SAMPLE_JPEG_BYTES);
    form.append("file", new File([copy], "receipt.jpg", { type: "image/jpeg" }));
    const draftResA = await ctx.app.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      headers: { cookie: cookieA },
      body: form,
    });
    expect(draftResA.status).toBe(201);
    const { draft: draftA } = (await draftResA.json()) as {
      draft: IntakeDraft;
    };

    await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({
        name: "爱丽丝的有机西红柿",
        quantity: 3,
        unit: "个",
        location: "fridge",
      }),
    });

    const convResA = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ title: "Alice 私密晚餐" }),
    });
    const { conversation: convA } = (await convResA.json()) as {
      conversation: Conversation;
    };

    // 4. User B MUST see zero inventory, empty allergens, and 404 on A's draft/conversation
    const invB = (await (
      await ctx.app.request("/api/v1/inventory", {
        headers: { cookie: cookieB },
      })
    ).json()) as { items: InventoryItem[] };
    expect(invB.items).toHaveLength(0);

    const profB = (await (
      await ctx.app.request("/api/v1/profile", {
        headers: { cookie: cookieB },
      })
    ).json()) as { profile: UserProfile };
    expect(profB.profile.allergens).toEqual([]);

    const crossDraft = await ctx.app.request(
      `/api/v1/intake-drafts/${draftA.id}`,
      { headers: { cookie: cookieB } },
    );
    expect(crossDraft.status).toBe(404);

    const crossConv = await ctx.app.request(
      `/api/v1/conversations/${convA.id}`,
      { headers: { cookie: cookieB } },
    );
    expect(crossConv.status).toBe(404);

    // 5. Verify separate physical directories on disk
    const dirA = path.join(dataDir, "users", userA.id);
    const dirB = path.join(dataDir, "users", userB.id);
    expect(fs.existsSync(path.join(dirA, "agentmeal.db"))).toBe(true);
    expect(fs.existsSync(path.join(dirB, "agentmeal.db"))).toBe(true);
    expect(
      fs.existsSync(
        path.join(dirA, "receipts", "2026-12", `${draftA.receiptImageId}.jpg`),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(dirB, "receipts"))).toBe(false);

    // 6. LRU eviction cap respected (maxActiveTenants=2)
    expect(ctx.tenantPool.activeCount).toBeLessThanOrEqual(2);
  });
});
