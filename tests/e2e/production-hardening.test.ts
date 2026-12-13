import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Conversation,
  InviteCode,
  MealLog,
  ReminderSettingsView,
  UserAccount,
  UserModelStatusView,
} from "@agent-meal/protocol";
import { createFakePiStreamFn } from "@agent-meal/adapters";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  FakeWebhookSender,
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

async function bootstrapAdminAndMember(
  ctx: ReturnType<typeof createServerApp>,
  options?: { chatQuota?: number; visionQuota?: number },
): Promise<{
  adminCookie: string;
  adminUser: UserAccount;
  memberCookie: string;
  memberUser: UserAccount;
}> {
  const bootRes = await ctx.app.request("/api/v1/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "admin_hardening",
      password: "AdminPassword123!",
    }),
  });
  expect(bootRes.status).toBe(201);
  const adminCookie = extractCookiePair(bootRes);
  const { user: adminUser } = (await bootRes.json()) as { user: UserAccount };

  await ctx.app.request("/api/v1/admin/settings/shared-provider", {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: adminCookie },
    body: JSON.stringify({
      provider: "deepseek",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKey: "sk-shared-hardening-secret-123456",
    }),
  });

  const invRes = await ctx.app.request("/api/v1/admin/invites", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: adminCookie },
    body: JSON.stringify({ maxUses: 5 }),
  });
  const { invite } = (await invRes.json()) as { invite: InviteCode };

  const regRes = await ctx.app.request("/api/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "member_hardening",
      password: "MemberPassword123!",
      inviteCode: invite.code,
    }),
  });
  expect(regRes.status).toBe(201);
  const memberCookie = extractCookiePair(regRes);
  const { user: memberUser } = (await regRes.json()) as { user: UserAccount };

  if (options?.chatQuota !== undefined || options?.visionQuota !== undefined) {
    await ctx.app.request(`/api/v1/admin/users/${memberUser.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        dailyChatQuota: options.chatQuota ?? 10,
        dailyVisionQuota: options.visionQuota ?? 10,
      }),
    });
  }

  return { adminCookie, adminUser, memberCookie, memberUser };
}

describe("P0 Production Hardening E2E (ADR 0008-0010)", () => {
  it("E2E-TENANT-REFCOUNT-EVICT: tracks in-flight single-DB scopes across concurrent users and drains cleanly on shutdown", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-refcnt-"));
    const clock = new FakeClock("2026-12-07T04:00:00.000Z");
    const { streamFn } = createFakePiStreamFn([
      { delayMs: 80, text: "租约保护测试回复" },
    ]);
    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      piStreamFn: streamFn,
      clock,
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const { adminCookie, memberCookie, memberUser } =
      await bootstrapAdminAndMember(ctx);

    const convRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ title: "租约测试" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    // Start slow SSE stream for member
    const slowChatPromise = ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "今晚吃什么？" }),
      },
    );

    // Wait briefly so member's scope lease is active inside streamSSE
    await new Promise((r) => setTimeout(r, 20));
    expect(ctx.tenantScope.getInFlightCount()).toBeGreaterThanOrEqual(1);

    // Another user accesses the unified DB concurrently while member stream is active
    const adminInvRes = await ctx.app.request("/api/v1/inventory", {
      headers: { cookie: adminCookie },
    });
    expect(adminInvRes.status).toBe(200);

    // Member's in-flight stream must complete cleanly without SQLite closed error
    const chatRes = await slowChatPromise;
    expect(chatRes.status).toBe(200);
    const events = parseSseEvents(await chatRes.text());
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(ctx.tenantScope.getInFlightCount()).toBe(0);

    // Maintenance sweep purges expired sessions
    ctx.controlRepo.createSession({
      id: "sess_old_expired",
      userId: memberUser.id,
      tokenHash: "f".repeat(64),
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2026-12-02T00:00:00.000Z",
      revokedAt: null,
    });
    const sweep = await ctx.runMaintenanceSweep();
    expect(sweep.skippedReentry).toBe(false);
    expect(sweep.purgedSessions).toBeGreaterThanOrEqual(1);

    // Graceful shutdown sets draining 503 while keeping /api/v1/health 200
    await ctx.beginShutdown(1_000);
    const healthDuringDrain = await ctx.app.request("/api/v1/health");
    expect(healthDuringDrain.status).toBe(200);
    const blockedDuringDrain = await ctx.app.request("/api/v1/inventory", {
      headers: { cookie: adminCookie },
    });
    expect(blockedDuringDrain.status).toBe(503);
    expect(await blockedDuringDrain.json()).toMatchObject({
      error: { code: "SERVICE_UNAVAILABLE", retryable: true },
    });
  });

  it("E2E-CONVERSATION-BUSY-LOCK: rejects concurrent messages on same conversation with 409 without charging extra quota", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-busy-"));
    const { streamFn } = createFakePiStreamFn([
      { delayMs: 100, text: "第一条完成" },
    ]);
    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-07T04:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const { memberCookie } = await bootstrapAdminAndMember(ctx, {
      chatQuota: 5,
    });
    const convRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ title: "并发锁测试" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    const req1Promise = ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "第一条提问" }),
      },
    );

    await new Promise((r) => setTimeout(r, 20));

    const req2 = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "并发重复提问" }),
      },
    );
    expect(req2.status).toBe(409);
    expect(await req2.json()).toMatchObject({
      error: { code: "CONVERSATION_BUSY", retryable: true },
    });

    const req1 = await req1Promise;
    expect(req1.status).toBe(200);
    const events = parseSseEvents(await req1.text());
    expect(events.some((e) => e.type === "done")).toBe(true);

    // Only 1 quota consumed and only 1 user + 1 assistant message persisted
    const settingsRes = await ctx.app.request("/api/v1/settings/provider", {
      headers: { cookie: memberCookie },
    });
    const { settings } = (await settingsRes.json()) as {
      settings: UserModelStatusView;
    };
    expect(settings.quota?.dailyChatUsed).toBe(1);

    const detailRes = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}`,
      { headers: { cookie: memberCookie } },
    );
    const detail = (await detailRes.json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(detail.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("E2E-HTTP-BODY-LIMIT-AND-ORIGIN: enforces body limits, same-origin CSRF checks, and security headers", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-http-"));
    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      trustProxy: true,
      clock: new FakeClock("2026-12-07T04:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const { memberCookie } = await bootstrapAdminAndMember(ctx);

    // Security headers on API response
    const healthRes = await ctx.app.request("/api/v1/health");
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(healthRes.headers.get("x-frame-options")).toBe("DENY");
    expect(healthRes.headers.get("referrer-policy")).toBe("same-origin");
    expect(healthRes.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    );

    // Oversized JSON (>1MB default) rejected with 413 PAYLOAD_TOO_LARGE
    const hugeJson = JSON.stringify({ name: "a".repeat(1_100_000) });
    const hugeJsonRes = await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: hugeJson,
    });
    expect(hugeJsonRes.status).toBe(413);
    expect(await hugeJsonRes.json()).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });

    // Oversized receipt upload (>11MB default) rejected with 413 PAYLOAD_TOO_LARGE
    const hugeForm = new FormData();
    hugeForm.set(
      "file",
      new File([new Uint8Array(11 * 1024 * 1024 + 512)], "huge.jpg", {
        type: "image/jpeg",
      }),
    );
    const hugeUploadRes = await ctx.app.request(
      "/api/v1/intake-drafts/from-image",
      {
        method: "POST",
        headers: { cookie: memberCookie },
        body: hugeForm,
      },
    );
    expect(hugeUploadRes.status).toBe(413);
    expect(await hugeUploadRes.json()).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });

    // Cross-site Origin rejected with 403 FORBIDDEN
    const evilOriginRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: memberCookie,
        origin: "https://evil.example.com",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "meal.example.com",
      },
      body: JSON.stringify({ title: "csrf" }),
    });
    expect(evilOriginRes.status).toBe(403);
    expect(await evilOriginRes.json()).toMatchObject({
      error: { code: "FORBIDDEN" },
    });

    // Sec-Fetch-Site: cross-site without Origin rejected
    const crossSiteRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: memberCookie,
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ title: "csrf2" }),
    });
    expect(crossSiteRes.status).toBe(403);

    // Matching proxied Origin allowed
    const goodOriginRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: memberCookie,
        origin: "https://meal.example.com",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "meal.example.com",
      },
      body: JSON.stringify({ title: "同源合法请求" }),
    });
    expect(goodOriginRes.status).toBe(201);
  });

  it("E2E-QUOTA-ROLLBACK-AND-TIMEZONE: validates before charging, refunds on upstream failure without output, and resets at local midnight", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-qtz-"));
    // 2026-12-06T15:50:00.000Z = 2026-12-06 23:50 Asia/Shanghai
    const clock = new FakeClock("2026-12-06T15:50:00.000Z");

    let chatMode: "fail_before_output" | "fail_after_output" | "ok" =
      "fail_before_output";
    const { streamFn: dynamicStreamFn } = createFakePiStreamFn(() => {
      if (chatMode === "fail_before_output") {
        return { errorMessage: "upstream 502 bad gateway" };
      }
      if (chatMode === "fail_after_output") {
        return {
          failAfterText: "已产出部分内容",
          errorMessage: "mid-stream drop",
        };
      }
      return { text: "次日正常回复" };
    });

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      quotaTimeZone: "Asia/Shanghai",
      visionProvider: new FakeVisionIntakeProvider(async () => {
        throw new Error("VLM timeout");
      }),
      piStreamFn: dynamicStreamFn,
      clock,
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const { memberCookie } = await bootstrapAdminAndMember(ctx, {
      chatQuota: 1,
      visionQuota: 1,
    });

    const getQuota = async () => {
      const res = await ctx.app.request("/api/v1/settings/provider", {
        headers: { cookie: memberCookie },
      });
      const body = (await res.json()) as { settings: UserModelStatusView };
      return body.settings.quota!;
    };

    // 1. Invalid non-image file rejected 415 BEFORE quota reservation
    const badForm = new FormData();
    badForm.set(
      "file",
      new File([new TextEncoder().encode("not an image")], "bad.txt", {
        type: "text/plain",
      }),
    );
    const badImgRes = await ctx.app.request(
      "/api/v1/intake-drafts/from-image",
      {
        method: "POST",
        headers: { cookie: memberCookie },
        body: badForm,
      },
    );
    expect(badImgRes.status).toBe(415);
    expect((await getQuota()).dailyVisionUsed).toBe(0);

    // 2. Valid image whose VLM fails/times out refunds vision quota back to 0
    const goodForm = new FormData();
    goodForm.set(
      "file",
      new File([SAMPLE_JPEG_BYTES], "receipt.jpg", { type: "image/jpeg" }),
    );
    const timeoutImgRes = await ctx.app.request(
      "/api/v1/intake-drafts/from-image",
      {
        method: "POST",
        headers: { cookie: memberCookie },
        body: goodForm,
      },
    );
    expect(timeoutImgRes.status).toBe(502);
    expect((await getQuota()).dailyVisionUsed).toBe(0);

    // 3. Chat failing before any output refunds chat quota back to 0
    const convRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ title: "配额回滚" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    chatMode = "fail_before_output";
    const chatFailRes = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "测试上游失败回滚" }),
      },
    );
    const failEvents = parseSseEvents(await chatFailRes.text());
    expect(failEvents.some((e) => e.type === "error")).toBe(true);
    expect((await getQuota()).dailyChatUsed).toBe(0);

    // 4. Chat failing AFTER producing output does NOT refund quota
    chatMode = "fail_after_output";
    const chatPartialRes = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "测试部分输出不回滚" }),
      },
    );
    const partialEvents = parseSseEvents(await chatPartialRes.text());
    expect(partialEvents.some((e) => e.type === "text_delta")).toBe(true);
    expect(partialEvents.some((e) => e.type === "error")).toBe(true);
    const qAfterPartial = await getQuota();
    expect(qAfterPartial.dailyChatUsed).toBe(1);
    expect(qAfterPartial.resetDate).toBe("2026-12-06");
    expect(qAfterPartial.timezone).toBe("Asia/Shanghai");

    // 5. Cross Asia/Shanghai midnight (still Dec 6 in UTC: 16:10Z = 00:10 CST) -> quota resets cleanly!
    clock.set("2026-12-06T16:10:00.000Z");
    const qNextDay = await getQuota();
    expect(qNextDay.resetDate).toBe("2026-12-07");
    expect(qNextDay.dailyChatUsed).toBe(0);

    chatMode = "ok";
    const chatNextDayRes = await ctx.app.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "新的一天" }),
      },
    );
    expect(chatNextDayRes.status).toBe(200);
    const nextEvents = parseSseEvents(await chatNextDayRes.text());
    expect(nextEvents.some((e) => e.type === "done")).toBe(true);
  });

  it("E2E-MODEL-TIMEOUT-AND-SSE-KEEPALIVE: emits SSE keepalive comments on slow turns and enforces MODEL_TIMEOUT with quota refund", async () => {
    // Part A: SSE keepalive comment emission on slow turn
    const dataDirA = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-ka-"));
    const { streamFn: slowStreamA } = createFakePiStreamFn([
      { delayMs: 140, text: "保活正常完成" },
    ]);
    const ctxA = createServerApp({
      dataDir: dataDirA,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      sseKeepaliveMs: 50,
      chatTimeoutMs: 5_000,
      piStreamFn: slowStreamA,
      clock: new FakeClock("2026-12-07T04:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctxA.close();
      fs.rmSync(dataDirA, { recursive: true, force: true });
    });

    const { memberCookie: cookieA } = await bootstrapAdminAndMember(ctxA);
    const convARes = await ctxA.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ title: "保活测试" }),
    });
    const { conversation: convA } = (await convARes.json()) as {
      conversation: Conversation;
    };

    const keepaliveRes = await ctxA.app.request(
      `/api/v1/conversations/${convA.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieA },
        body: JSON.stringify({ content: "慢思考问题" }),
      },
    );
    expect(keepaliveRes.status).toBe(200);
    const rawSse = await keepaliveRes.text();
    expect(rawSse).toContain(": ping\n\n");
    const parsedA = parseSseEvents(rawSse);
    expect(parsedA.some((e) => e.type === "done")).toBe(true);

    // Part B: Hanging stream hits server chatTimeoutMs -> MODEL_TIMEOUT + quota refunded
    const dataDirB = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-to-"));
    const { streamFn: hangingStreamB } = createFakePiStreamFn([{ hang: true }]);
    const ctxB = createServerApp({
      dataDir: dataDirB,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      chatTimeoutMs: 60,
      sseKeepaliveMs: 500,
      piStreamFn: hangingStreamB,
      clock: new FakeClock("2026-12-07T04:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctxB.close();
      fs.rmSync(dataDirB, { recursive: true, force: true });
    });

    const { memberCookie: cookieB } = await bootstrapAdminAndMember(ctxB, {
      chatQuota: 1,
    });
    const convBRes = await ctxB.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieB },
      body: JSON.stringify({ title: "超时测试" }),
    });
    const { conversation: convB } = (await convBRes.json()) as {
      conversation: Conversation;
    };

    const timeoutRes = await ctxB.app.request(
      `/api/v1/conversations/${convB.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieB },
        body: JSON.stringify({ content: "挂死请求" }),
      },
    );
    expect(timeoutRes.status).toBe(200);
    const timeoutEvents = parseSseEvents(await timeoutRes.text());
    expect(timeoutEvents).toContainEqual(
      expect.objectContaining({
        type: "error",
        code: "MODEL_TIMEOUT",
        retryable: true,
      }),
    );

    const settingsB = await ctxB.app.request("/api/v1/settings/provider", {
      headers: { cookie: cookieB },
    });
    const { settings } = (await settingsB.json()) as {
      settings: UserModelStatusView;
    };
    expect(settings.quota?.dailyChatUsed).toBe(0);
  });

  it("E2E-SQLITE-HARDENING-AND-TX-INTEGRITY: preserves decide() expired/allergen audits, normalizes mealDate boundaries, backs off failed webhooks without Lost Update, and guards sweep reentrancy/shutdown", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-hard-"));
    // 2026-12-07T10:00:00Z = 18:00 Asia/Shanghai
    const clock = new FakeClock("2026-12-07T10:00:00.000Z");
    const webhookSender = new FakeWebhookSender();
    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      webhookSender,
      clock,
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const { memberCookie, memberUser } = await bootstrapAdminAndMember(ctx);

    // 1. PendingAction expired status + allergen.blocked audit persist despite 409 / 422 errors
    const convRes = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ title: "事务加固测试" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    const scope = ctx.tenantScope.createScope(memberUser.id);
    const paExpire = scope.pendingActionService.propose({
      conversationId: conversation.id,
      actionType: "meal_log_record",
      title: "记录餐食：清炒菜心",
      payload: {
        mealDate: "2026-12-07",
        mealSlot: "dinner",
        title: "清炒菜心",
        usedItems: [],
      },
    });
    const paAllergen = scope.pendingActionService.propose({
      conversationId: conversation.id,
      actionType: "meal_log_record",
      title: "记录餐食：拌黄瓜",
      payload: {
        mealDate: "2026-12-07",
        mealSlot: "dinner",
        title: "拌黄瓜",
        usedItems: [],
      },
    });

    // Update allergen to 花生, then approve with overridePayload containing 花生 -> 422 + persisted audit
    await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ allergens: ["花生"] }),
    });
    const blockedRes = await ctx.app.request(
      `/api/v1/pending-actions/${paAllergen.id}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({
          decision: "approve",
          overridePayload: {
            title: "花生米拌黄瓜",
            usedItems: [
              { itemId: null, name: "花生米", quantity: 30, unit: "g" },
            ],
          },
        }),
      },
    );
    expect(blockedRes.status).toBe(422);
    expect(await blockedRes.json()).toMatchObject({
      error: { code: "ALLERGEN_BLOCKED" },
    });
    expect(
      scope.auditRepo
        .listRecent(20)
        .some((a) => a.eventType === "allergen.blocked"),
    ).toBe(true);
    expect(scope.pendingActionService.getById(paAllergen.id).status).toBe(
      "pending",
    );

    // Advance 25 hours so paExpire expires -> 409 + persisted expired status & audit
    clock.advanceMinutes(25 * 60);
    const expiredRes = await ctx.app.request(
      `/api/v1/pending-actions/${paExpire.id}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ decision: "approve" }),
      },
    );
    expect(expiredRes.status).toBe(409);
    expect(scope.pendingActionService.getById(paExpire.id).status).toBe(
      "expired",
    );
    expect(
      scope.auditRepo
        .listRecent(20)
        .some(
          (a) =>
            a.eventType === "pending_action.expired" &&
            a.entityId === paExpire.id,
        ),
    ).toBe(true);

    // 2. MealLog YYYY-MM-DD normalization & same-day boundary query (days=0)
    // Clock is now 2026-12-08T11:00:00.000Z
    const createMealRes = await ctx.app.request("/api/v1/meal-logs", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({
        mealDate: "2026-12-08T10:30:00.000Z",
        mealSlot: "dinner",
        title: "清蒸鲈鱼",
        usedItems: [],
      }),
    });
    expect(createMealRes.status).toBe(201);
    const { log: createdMeal } = (await createMealRes.json()) as {
      log: MealLog;
    };
    expect(createdMeal.mealDate).toBe("2026-12-08");

    const sameDayRes = await ctx.app.request("/api/v1/meal-logs?days=0", {
      headers: { cookie: memberCookie },
    });
    expect(sameDayRes.status).toBe(200);
    const { logs: sameDayLogs } = (await sameDayRes.json()) as {
      logs: MealLog[];
    };
    expect(sameDayLogs.map((l) => l.id)).toContain(createdMeal.id);

    // 3. Reminder webhook exponential backoff + daily cap + concurrent update no Lost Update
    // Set clock to 2026-12-08T10:00:00Z (18:00 Asia/Shanghai)
    clock.set("2026-12-08T10:00:00.000Z");
    await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({
        name: "临期酸奶",
        category: "egg_dairy",
        quantity: 2,
        unit: "杯",
        location: "fridge",
        expiresAt: "2026-12-09T10:00:00.000Z",
      }),
    });
    await ctx.app.request("/api/v1/settings/reminders", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({
        enabled: true,
        channel: "generic_json",
        withinDays: 3,
        remindHour: 18,
        timezone: "Asia/Shanghai",
        webhookUrl: "https://hooks.example.com/hardening",
      }),
    });

    webhookSender.nextResult = {
      ok: false,
      statusCode: 503,
      errorMessage: "service unavailable",
    };

    // Fail #1 -> backoff 15m
    await ctx.runMaintenanceSweep();
    expect(webhookSender.sentRequests).toHaveLength(1);

    // +5m -> skipped in SQL due to next_retry_at
    clock.advanceMinutes(5);
    await ctx.runMaintenanceSweep();
    expect(webhookSender.sentRequests).toHaveLength(1);

    // +10m (total +15m) -> Fail #2 -> backoff 60m
    clock.advanceMinutes(10);
    await ctx.runMaintenanceSweep();
    expect(webhookSender.sentRequests).toHaveLength(2);

    // +60m -> Fail #3 -> daily cap (3) reached
    clock.advanceMinutes(60);
    await ctx.runMaintenanceSweep();
    expect(webhookSender.sentRequests).toHaveLength(3);

    // +120m same local day -> still capped
    clock.advanceMinutes(120);
    await ctx.runMaintenanceSweep();
    expect(webhookSender.sentRequests).toHaveLength(3);

    // 4. Next local day: slow webhook tests BOTH (a) no Lost Update on concurrent PUT,
    // (b) sweep reentrancy guard, and (c) beginShutdown waits for active sweep before closing DB
    clock.set("2026-12-09T10:05:00.000Z"); // 18:05 Asia/Shanghai next day
    webhookSender.nextResult = { ok: true, statusCode: 200 };
    const origSend = webhookSender.send.bind(webhookSender);
    let releaseWebhook!: () => void;
    const webhookGate = new Promise<void>((r) => {
      releaseWebhook = r;
    });
    const webhookEntered = new Promise<void>((resolveEnter) => {
      webhookSender.send = async (req) => {
        // Concurrent user update while webhook HTTP request is in-flight
        const putRes = await ctx.app.request("/api/v1/settings/reminders", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie: memberCookie },
          body: JSON.stringify({ withinDays: 5, remindHour: 20 }),
        });
        expect(putRes.status).toBe(200);
        resolveEnter();
        await webhookGate;
        return origSend(req);
      };
    });

    const sweep1Promise = ctx.runMaintenanceSweep();
    await webhookEntered;

    // Concurrent re-entrant sweep immediately returns skippedReentry: true
    const sweep2 = await ctx.runMaintenanceSweep();
    expect(sweep2.skippedReentry).toBe(true);
    expect(sweep2.remindersSent).toBe(0);

    // Start graceful shutdown while sweep1 is still in-flight -> waits until sweep1 completes
    const shutdownPromise = ctx.beginShutdown(2_000);
    await new Promise((r) => setTimeout(r, 20));
    releaseWebhook();

    const sweep1 = await sweep1Promise;
    expect(sweep1.skippedReentry).toBe(false);
    expect(sweep1.remindersSent).toBe(1);
    await shutdownPromise;

    // Reopen agentmeal.db read-only to verify Lost-Update protection persisted both delivery outcome AND user's new config
    const { SqliteDatabase, createTenantRepositories } = await import(
      "@agent-meal/adapters"
    );
    const verifyDb = new SqliteDatabase(path.join(dataDir, "agentmeal.db"));
    try {
      const verifySettings = createTenantRepositories(
        verifyDb,
        memberUser.id,
      ).reminderSettings.get();
      expect(verifySettings?.lastStatus).toBe("sent");
      expect(verifySettings?.lastSentLocalDate).toBe("2026-12-09");
      expect(verifySettings?.withinDays).toBe(5);
      expect(verifySettings?.remindHour).toBe(20);
      const viewCheck: Partial<ReminderSettingsView> = {
        withinDays: verifySettings?.withinDays,
      };
      expect(viewCheck.withinDays).toBe(5);
    } finally {
      verifyDb.close();
    }
  });
});
