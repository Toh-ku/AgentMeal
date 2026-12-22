import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ActiveConversationRunView,
  AgentSseEvent,
  Conversation,
  Message,
  UserModelStatusView,
} from "@agent-meal/protocol";
import { createFakePiStreamFn } from "../../packages/adapters/src/index.js";
import {
  FakeClock,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "../../packages/fakes/src/index.js";
import { createServerApp } from "../../apps/server/src/index.js";
import {
  bootstrapAdminCookie,
  extractCookiePair,
} from "./helpers/auth-client.js";
import { parseSseEvents } from "./helpers/sse.js";

function parseSseFramesWithIds(
  raw: string,
): Array<{ id: number | null; event: AgentSseEvent }> {
  const frames: Array<{ id: number | null; event: AgentSseEvent }> = [];
  for (const block of raw.replace(/\r\n/g, "\n").split("\n\n")) {
    let id: number | null = null;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) {
        const parsed = Number(line.slice(3).trim());
        if (Number.isInteger(parsed)) id = parsed;
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      frames.push({
        id,
        event: JSON.parse(dataLines.join("\n")) as AgentSseEvent,
      });
    }
  }
  return frames;
}

function extractLatestUserText(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .map((part) =>
          part && typeof part === "object" && "text" in part
            ? String((part as { text: unknown }).text)
            : "",
        )
        .join("");
      if (text) return text;
    }
  }
  return "";
}

describe("Detached ConversationRun & SSE Reattach E2E (ADR 0031)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("E2E-DETACHED-CHAT-RUN-REATTACH: continues after SSE disconnect, reattaches losslessly via afterSeq, guards delete & concurrency cap, and applies cancel quota semantics", async () => {
    const dataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "agentmeal-detached-"),
    );
    const { streamFn } = createFakePiStreamFn((context) => {
      const text = extractLatestUserText(
        context.messages as ReadonlyArray<{ role?: string; content?: unknown }>,
      );
      if (text.includes("断连续流")) {
        return {
          textChunks: ["第一段：", "推荐番茄滑蛋，", "15分钟搞定。"],
          chunkDelayMs: 65,
        };
      }
      if (text.includes("并行会话A")) {
        return { delayMs: 140, text: "并行A结果" };
      }
      if (text.includes("并行会话B")) {
        return { delayMs: 140, text: "并行B结果" };
      }
      if (text.includes("无正文取消")) {
        return { delayMs: 600, text: "不应该输出的内容" };
      }
      if (text.includes("半截正文取消")) {
        return {
          textChunks: ["已输出前半段", "，后半段不该出现"],
          chunkDelayMs: 160,
        };
      }
      return { text: "默认回复" };
    });

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      piStreamFn: streamFn,
      maxConcurrentRunsPerUser: 2,
      completedRunRetentionMs: 5_000,
      clock: new FakeClock("2026-12-22T06:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const adminCookie = await bootstrapAdminCookie(ctx.app);
    await ctx.app.request("/api/v1/admin/settings/shared-provider", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: "sk-detached-test-12345678",
      }),
    });
    const invRes = await ctx.app.request("/api/v1/admin/invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ maxUses: 1 }),
    });
    const { invite } = (await invRes.json()) as { invite: { code: string } };
    const regRes = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "member_detached",
        password: "MemberPassword123!",
        inviteCode: invite.code,
      }),
    });
    const memberCookie = extractCookiePair(regRes);
    const { user: memberUser } = (await regRes.json()) as {
      user: { id: string };
    };
    await ctx.app.request(`/api/v1/admin/users/${memberUser.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ dailyChatQuota: 10 }),
    });

    const createConv = async (title: string): Promise<Conversation> => {
      const res = await ctx.app.request("/api/v1/conversations", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ title }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { conversation: Conversation }).conversation;
    };

    const getChatQuotaUsed = async (): Promise<number> => {
      const res = await ctx.app.request("/api/v1/settings/provider", {
        headers: { cookie: memberCookie },
      });
      const body = (await res.json()) as { settings: UserModelStatusView };
      return body.settings.quota.dailyChatUsed;
    };

    // 1. Start stream, disconnect client after first chunk, verify delete guard & lossless reattach
    const conv1 = await createConv("续流会话");
    const disconnectController = new AbortController();
    const firstStreamRes = await ctx.app.request(
      `/api/v1/conversations/${conv1.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "测试断连续流" }),
        signal: disconnectController.signal,
      },
    );
    expect(firstStreamRes.status).toBe(200);

    const reader = firstStreamRes.body!.getReader();
    const decoder = new TextDecoder();
    let seenRaw = "";
    let seenFrames: Array<{ id: number | null; event: AgentSseEvent }> = [];
    while (seenFrames.length === 0) {
      const { value, done } = await reader.read();
      if (done) break;
      seenRaw += decoder.decode(value, { stream: true });
      seenFrames = parseSseFramesWithIds(seenRaw);
    }
    const firstTextFrame = seenFrames.find(
      (f) => f.event.type === "text_delta",
    );
    expect(firstTextFrame?.event).toEqual({
      type: "text_delta",
      delta: "第一段：",
    });
    expect(firstTextFrame?.id).toBe(1);

    // Simulate mobile background / client disconnect
    disconnectController.abort();
    await reader.cancel().catch(() => undefined);

    // Conversation is still actively running on server
    const listRes = await ctx.app.request("/api/v1/conversations", {
      headers: { cookie: memberCookie },
    });
    const listBody = (await listRes.json()) as {
      conversations: Conversation[];
      activeConversationIds: string[];
    };
    expect(listBody.activeConversationIds).toContain(conv1.id);

    const midDetailRes = await ctx.app.request(
      `/api/v1/conversations/${conv1.id}`,
      { headers: { cookie: memberCookie } },
    );
    const midDetail = (await midDetailRes.json()) as {
      activeRun: ActiveConversationRunView | null;
    };
    expect(midDetail.activeRun).not.toBeNull();
    expect(midDetail.activeRun?.status).toBe("running");

    // Deleting an actively running conversation must be rejected with 409 CONVERSATION_BUSY
    const busyDeleteRes = await ctx.app.request(
      `/api/v1/conversations/${conv1.id}`,
      { method: "DELETE", headers: { cookie: memberCookie } },
    );
    expect(busyDeleteRes.status).toBe(409);
    expect(await busyDeleteRes.json()).toMatchObject({
      error: { code: "CONVERSATION_BUSY", retryable: true },
    });

    // Reattach from afterSeq=1 -> receives ONLY remaining chunks + done (zero duplicates)
    const reattachRes = await ctx.app.request(
      `/api/v1/conversations/${conv1.id}/stream?afterSeq=1`,
      { headers: { cookie: memberCookie } },
    );
    expect(reattachRes.status).toBe(200);
    const tailFrames = parseSseFramesWithIds(await reattachRes.text());
    const tailDeltas = tailFrames
      .filter((f) => f.event.type === "text_delta")
      .map((f) => (f.event as { delta: string }).delta);
    expect(tailDeltas).toEqual(["推荐番茄滑蛋，", "15分钟搞定。"]);
    expect(tailFrames.some((f) => f.event.type === "done")).toBe(true);

    // Persisted assistant message contains full text and activeRun is cleared
    const doneDetailRes = await ctx.app.request(
      `/api/v1/conversations/${conv1.id}`,
      { headers: { cookie: memberCookie } },
    );
    const doneDetail = (await doneDetailRes.json()) as {
      messages: Message[];
      activeRun: ActiveConversationRunView | null;
    };
    expect(doneDetail.activeRun).toBeNull();
    const assistants1 = doneDetail.messages.filter(
      (m) => m.role === "assistant",
    );
    expect(assistants1).toHaveLength(1);
    expect(assistants1[0]?.content).toBe("第一段：推荐番茄滑蛋，15分钟搞定。");
    expect(await getChatQuotaUsed()).toBe(1);

    // Reattaching after completion with latest seq returns 204 No Content
    const lastSeq = tailFrames[tailFrames.length - 1]?.id ?? 99;
    const noContentRes = await ctx.app.request(
      `/api/v1/conversations/${conv1.id}/stream?afterSeq=${lastSeq}`,
      { headers: { cookie: memberCookie } },
    );
    expect(noContentRes.status).toBe(204);

    // 2. Parallel conversations allowed up to maxConcurrentRunsPerUser (2); 3rd returns 429 RATE_LIMITED
    const convA = await createConv("会话A");
    const convB = await createConv("会话B");
    const convC = await createConv("会话C");

    const reqA = ctx.app.request(`/api/v1/conversations/${convA.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ content: "并行会话A" }),
    });
    const reqB = ctx.app.request(`/api/v1/conversations/${convB.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie },
      body: JSON.stringify({ content: "并行会话B" }),
    });

    await new Promise((r) => setTimeout(r, 25));

    const reqC = await ctx.app.request(
      `/api/v1/conversations/${convC.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "超出并发上限" }),
      },
    );
    expect(reqC.status).toBe(429);
    expect(await reqC.json()).toMatchObject({
      error: { code: "RATE_LIMITED", retryable: true },
    });

    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const eventsA = parseSseEvents(await resA.text());
    const eventsB = parseSseEvents(await resB.text());
    expect(eventsA.find((e) => e.type === "done")).toMatchObject({
      content: "并行A结果",
    });
    expect(eventsB.find((e) => e.type === "done")).toMatchObject({
      content: "并行B结果",
    });
    // Only conv1 + convA + convB charged (convC rejected before quota)
    expect(await getChatQuotaUsed()).toBe(3);

    // 3a. Explicit cancel BEFORE any text output -> no assistant message persisted + quota refunded
    const convCancelEmpty = await createConv("空取消会话");
    const emptyCancelReq = ctx.app.request(
      `/api/v1/conversations/${convCancelEmpty.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "测试无正文取消" }),
      },
    );
    await new Promise((r) => setTimeout(r, 30));

    const cancelEmptyOut = await ctx.app.request(
      `/api/v1/conversations/${convCancelEmpty.id}/cancel`,
      { method: "POST", headers: { cookie: memberCookie } },
    );
    expect(cancelEmptyOut.status).toBe(200);
    expect(await cancelEmptyOut.json()).toEqual({
      cancelled: true,
      conversationId: convCancelEmpty.id,
    });

    const emptyCancelStream = await emptyCancelReq;
    const emptyCancelEvents = parseSseEvents(await emptyCancelStream.text());
    expect(emptyCancelEvents.find((e) => e.type === "cancelled")).toMatchObject(
      {
        type: "cancelled",
        assistantMessageId: null,
        content: "",
      },
    );
    expect(await getChatQuotaUsed()).toBe(3); // refunded!

    const emptyDetailRes = await ctx.app.request(
      `/api/v1/conversations/${convCancelEmpty.id}`,
      { headers: { cookie: memberCookie } },
    );
    const emptyDetail = (await emptyDetailRes.json()) as {
      messages: Message[];
    };
    expect(
      emptyDetail.messages.filter((m) => m.role === "assistant"),
    ).toHaveLength(0);

    // Idempotent cancel when idle returns cancelled: false
    const idleCancelRes = await ctx.app.request(
      `/api/v1/conversations/${convCancelEmpty.id}/cancel`,
      { method: "POST", headers: { cookie: memberCookie } },
    );
    expect(idleCancelRes.status).toBe(200);
    expect(await idleCancelRes.json()).toEqual({
      cancelled: false,
      conversationId: convCancelEmpty.id,
    });

    // 3b. Explicit cancel AFTER partial text output -> partial text persisted & quota NOT refunded
    const convCancelPartial = await createConv("半截取消会话");
    const partialStreamRes = await ctx.app.request(
      `/api/v1/conversations/${convCancelPartial.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: memberCookie },
        body: JSON.stringify({ content: "测试半截正文取消" }),
      },
    );
    expect(partialStreamRes.status).toBe(200);
    const partialReader = partialStreamRes.body!.getReader();
    let partialRaw = "";
    while (!partialRaw.includes("已输出前半段")) {
      const { value, done } = await partialReader.read();
      if (done) break;
      partialRaw += decoder.decode(value, { stream: true });
    }

    const cancelPartialOut = await ctx.app.request(
      `/api/v1/conversations/${convCancelPartial.id}/cancel`,
      { method: "POST", headers: { cookie: memberCookie } },
    );
    expect(cancelPartialOut.status).toBe(200);
    expect(await cancelPartialOut.json()).toEqual({
      cancelled: true,
      conversationId: convCancelPartial.id,
    });

    while (true) {
      const { value, done } = await partialReader.read();
      if (done) break;
      partialRaw += decoder.decode(value, { stream: true });
    }
    const partialEvents = parseSseEvents(partialRaw);
    expect(partialEvents.find((e) => e.type === "cancelled")).toMatchObject({
      type: "cancelled",
      content: "已输出前半段",
    });

    const partialDetailRes = await ctx.app.request(
      `/api/v1/conversations/${convCancelPartial.id}`,
      { headers: { cookie: memberCookie } },
    );
    const partialDetail = (await partialDetailRes.json()) as {
      messages: Message[];
    };
    const partialAssistants = partialDetail.messages.filter(
      (m) => m.role === "assistant",
    );
    expect(partialAssistants).toHaveLength(1);
    expect(partialAssistants[0]?.content).toBe("已输出前半段");
    expect(await getChatQuotaUsed()).toBe(4); // charged because partial text was kept
  });
});
