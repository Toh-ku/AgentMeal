import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdminOverview,
  AdminUserSummary,
  InviteCode,
  UserAccount,
} from "@agent-meal/protocol";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { extractCookiePair } from "./helpers/auth-client.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-ADMIN-OPS", () => {
  it("enforces admin role on /api/v1/admin/*, reports tenant disk usage, revokes invites, and immediately invalidates disabled user sessions", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-admin-"));
    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      visionProvider: new FakeVisionIntakeProvider(),
      clock: new FakeClock("2026-12-06T12:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const bootRes = await ctx.app.request("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "admin_ops",
        password: "AdminPassword123!",
      }),
    });
    const adminCookie = extractCookiePair(bootRes);

    // Create 2 invites: one to use, one to revoke
    const inv1 = (
      (await (
        await ctx.app.request("/api/v1/admin/invites", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: adminCookie },
          body: JSON.stringify({ maxUses: 1, note: "usable" }),
        })
      ).json()) as { invite: InviteCode }
    ).invite;

    const inv2 = (
      (await (
        await ctx.app.request("/api/v1/admin/invites", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: adminCookie },
          body: JSON.stringify({ maxUses: 5, note: "to-revoke" }),
        })
      ).json()) as { invite: InviteCode }
    ).invite;

    // Revoke inv2 -> cannot register with it
    const revokeRes = await ctx.app.request(`/api/v1/admin/invites/${inv2.id}`, {
      method: "DELETE",
      headers: { cookie: adminCookie },
    });
    expect(revokeRes.status).toBe(200);

    const regRevoked = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "blocked_reg",
        password: "Password123!",
        inviteCode: inv2.code,
      }),
    });
    expect(regRevoked.status).toBe(400);

    // Register normal user with inv1
    const regUser = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "regular_user",
        password: "UserPassword123!",
        inviteCode: inv1.code,
      }),
    });
    expect(regUser.status).toBe(201);
    const userCookie = extractCookiePair(regUser);
    const { user } = (await regUser.json()) as { user: UserAccount };

    // Normal user gets 403 FORBIDDEN on all admin endpoints
    for (const adminPath of [
      "/api/v1/admin/overview",
      "/api/v1/admin/invites",
      "/api/v1/admin/users",
      "/api/v1/admin/settings/shared-provider",
    ]) {
      const forbidden = await ctx.app.request(adminPath, {
        headers: { cookie: userCookie },
      });
      expect(forbidden.status).toBe(403);
      expect(await forbidden.json()).toMatchObject({
        error: { code: "FORBIDDEN" },
      });
    }

    // Upload a receipt image for regular_user so SQL-aggregated receipt storageBytes > 0
    const receiptForm = new FormData();
    const imgCopy = new Uint8Array(SAMPLE_JPEG_BYTES.byteLength);
    imgCopy.set(SAMPLE_JPEG_BYTES);
    receiptForm.append(
      "file",
      new File([imgCopy], "receipt.jpg", { type: "image/jpeg" }),
    );
    const draftUpload = await ctx.app.request(
      "/api/v1/intake-drafts/from-image",
      {
        method: "POST",
        headers: { cookie: userCookie },
        body: receiptForm,
      },
    );
    expect(draftUpload.status).toBe(201);

    // Admin lists users & sees exact SQL-aggregated storageBytes (no recursive fs scan)
    const usersList = (await (
      await ctx.app.request("/api/v1/admin/users", {
        headers: { cookie: adminCookie },
      })
    ).json()) as { users: AdminUserSummary[] };
    const listedUser = usersList.users.find((u) => u.id === user.id);
    expect(listedUser).toBeDefined();
    expect(listedUser!.storageBytes).toBe(SAMPLE_JPEG_BYTES.byteLength);

    const overview = (await (
      await ctx.app.request("/api/v1/admin/overview", {
        headers: { cookie: adminCookie },
      })
    ).json()) as { overview: AdminOverview };
    expect(overview.overview.totalUsers).toBe(2);
    expect(overview.overview.totalStorageBytes).toBe(
      SAMPLE_JPEG_BYTES.byteLength,
    );

    // Admin disables regular_user -> active session immediately invalidated and tenant handle evicted
    const disableRes = await ctx.app.request(`/api/v1/admin/users/${user.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ status: "disabled", dailyChatQuota: 5 }),
    });
    expect(disableRes.status).toBe(200);

    const kicked = await ctx.app.request("/api/v1/inventory", {
      headers: { cookie: userCookie },
    });
    expect(kicked.status).toBe(401);

    const relogin = await ctx.app.request("/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "regular_user",
        password: "UserPassword123!",
      }),
    });
    expect(relogin.status).toBe(403);
  });
});
