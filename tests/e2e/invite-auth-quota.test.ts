import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Conversation,
  InviteCode,
  UserAccount,
  UserModelStatusView,
} from "@agent-meal/protocol";
import { createFakePiStreamFn } from "@agent-meal/adapters";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { extractCookiePair } from "./helpers/auth-client.js";
import { parseSseEvents } from "./helpers/sse.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-INVITE-AUTH-QUOTA", () => {
  it("enforces invite registration, login rate limiting, HTTPS Secure cookies under trustProxy, unified shared quota, removed user BYOK write endpoint, and zero shared-key exposure", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-quota-"));
    const adminSharedSecret = "sk-admin-shared-secret-99887766";

    const { streamFn } = createFakePiStreamFn((_, idx) => ({
      text: `推荐回复 #${idx + 1}`,
    }));

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      trustProxy: true,
      authRateLimit: { windowMs: 60_000, maxRequests: 3 },
      visionProvider: new FakeVisionIntakeProvider(),
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-06T12:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // 1. Bootstrap admin over trusted HTTPS proxy header -> Secure cookie set
    const bootRes = await ctx.app.request("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
        "cf-connecting-ip": "203.0.113.10",
      },
      body: JSON.stringify({
        username: "admin_main",
        password: "AdminPassword123!",
      }),
    });
    expect(bootRes.status).toBe(201);
    expect(bootRes.headers.get("set-cookie")).toContain("Secure");
    expect(bootRes.headers.get("set-cookie")).toContain("HttpOnly");
    const adminCookie = extractCookiePair(bootRes);

    // Configure admin shared key
    const sharedPut = await ctx.app.request(
      "/api/v1/admin/settings/shared-provider",
      {
        method: "PUT",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          provider: "deepseek",
          chatModel: "deepseek-chat",
          visionModel: "deepseek-flash",
          apiKey: adminSharedSecret,
        }),
      },
    );
    expect(sharedPut.status).toBe(200);

    // Create 1-use invite code
    const inviteRes = await ctx.app.request("/api/v1/admin/invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ maxUses: 1 }),
    });
    const { invite } = (await inviteRes.json()) as { invite: InviteCode };

    // Invalid invite rejected
    const badReg = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.20",
      },
      body: JSON.stringify({
        username: "stranger_01",
        password: "Password123!",
        inviteCode: "INV-INVALID000",
      }),
    });
    expect(badReg.status).toBe(400);

    // Valid invite registration succeeds
    const regRes = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.21",
      },
      body: JSON.stringify({
        username: "member_01",
        password: "MemberPassword123!",
        inviteCode: invite.code,
      }),
    });
    expect(regRes.status).toBe(201);
    const memberCookie = extractCookiePair(regRes);
    const { user: member } = (await regRes.json()) as { user: UserAccount };

    // Set tight daily quota for member: 1 chat, 1 vision
    await ctx.app.request(`/api/v1/admin/users/${member.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ dailyChatQuota: 1, dailyVisionQuota: 1 }),
    });

    // Regular user's /settings/provider is read-only: returns configured + quota and ZERO admin secret/mask/provider config
    const settingsRes = await ctx.app.request("/api/v1/settings/provider", {
      headers: { cookie: memberCookie },
    });
    expect(settingsRes.status).toBe(200);
    const settingsText = await settingsRes.text();
    expect(settingsText).not.toContain(adminSharedSecret);
    expect(settingsText).not.toContain("7766");
    expect(settingsText).not.toContain("deepseek");
    const parsedSettings = JSON.parse(settingsText) as {
      settings: UserModelStatusView;
    };
    expect(parsedSettings.settings.configured).toBe(true);
    expect(parsedSettings.settings.quota.source).toBe("shared_quota");
    expect(parsedSettings.settings.quota.dailyChatLimit).toBe(1);

    // ADR 0025: ordinary user cannot PUT /api/v1/settings/provider anymore
    const removedPut = await ctx.app.request("/api/v1/settings/provider", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: "sk-user-byok-should-not-exist",
      }),
    });
    expect(removedPut.status).toBe(404);

    // 1st chat consumes shared quota (1/1)
    const convRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ title: "配额测试" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    const chat1 = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "第一句" }),
      },
    );
    expect(chat1.status).toBe(200);
    expect(parseSseEvents(await chat1.text()).some((e) => e.type === "done")).toBe(
      true,
    );

    // 2nd chat exceeds daily shared quota -> 429 QUOTA_EXCEEDED (guides contacting admin, never mentions BYOK)
    const chat2 = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "第二句超限" }),
      },
    );
    expect(chat2.status).toBe(429);
    const quotaErr = (await chat2.json()) as {
      error: { code: string; message: string };
    };
    expect(quotaErr.error.code).toBe("QUOTA_EXCEEDED");
    expect(quotaErr.error.message).toContain("联系管理员");

    // Local inventory CRUD remains 100% available even when shared AI quota is exhausted!
    const invCreate = await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({
        name: "鸡蛋",
        quantity: 6,
        unit: "个",
        location: "fridge",
      }),
    });
    expect(invCreate.status).toBe(201);

    // Admin increases member's daily quota -> member immediately regains chat & vision access
    const raiseRes = await ctx.app.request(`/api/v1/admin/users/${member.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ dailyChatQuota: 5, dailyVisionQuota: 2 }),
    });
    expect(raiseRes.status).toBe(200);

    const chat3 = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "提额后继续聊" }),
      },
    );
    expect(chat3.status).toBe(200);

    const form = new FormData();
    const copy = new Uint8Array(SAMPLE_JPEG_BYTES.byteLength);
    copy.set(SAMPLE_JPEG_BYTES);
    form.append("file", new File([copy], "receipt.jpg", { type: "image/jpeg" }));
    const visionRes = await ctx.app.request(
      "/api/v1/intake-drafts/from-image",
      {
        method: "POST",
        headers: { cookie: memberCookie },
        body: form,
      },
    );
    expect(visionRes.status).toBe(201);

    const afterSettings = (await (
      await ctx.app.request("/api/v1/settings/provider", {
        headers: { cookie: memberCookie },
      })
    ).json()) as { settings: UserModelStatusView };
    expect(afterSettings.settings.quota.dailyChatUsed).toBe(2);
    expect(afterSettings.settings.quota.dailyVisionUsed).toBe(1);

    // Brute-force login from same CF-Connecting-IP triggers 429 RATE_LIMITED
    for (let i = 0; i < 3; i += 1) {
      const attempt = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.77",
        },
        body: JSON.stringify({
          username: "member_01",
          password: "WrongPassword!",
        }),
      });
      expect(attempt.status).toBe(401);
    }
    const throttled = await ctx.app.request("/api/v1/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.77",
      },
      body: JSON.stringify({
        username: "member_01",
        password: "WrongPassword!",
      }),
    });
    expect(throttled.status).toBe(429);
    expect(await throttled.json()).toMatchObject({
      error: { code: "RATE_LIMITED" },
    });
  });
});
