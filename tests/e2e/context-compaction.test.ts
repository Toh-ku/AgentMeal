import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ContextSummary, Conversation } from "@agent-meal/protocol";
import { createFakePiStreamFn } from "@agent-meal/adapters";
import { FakeClock, SequentialIdGenerator } from "@agent-meal/fakes";
import { createAuthenticatedServer } from "./helpers/auth-client.js";
import { parseSseEvents } from "./helpers/sse.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-CONTEXT-COMPACTION", () => {
  it("triggers rolling ContextSummary after message threshold while preserving allergens and WorkingContext constraints", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-cmp-"));
    const { streamFn, capturedContexts } = createFakePiStreamFn((_, idx) => ({
      text: `第 ${idx + 1} 轮回复：已记住您的约束。`,
    }));

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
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
      body: JSON.stringify({
        allergens: ["花生"],
        dislikes: ["香菜"],
      }),
    });

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "长对话测试" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    await ctx.request(
      `/api/v1/conversations/${conversation.id}/working-context`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mealSlot: "dinner",
          maxPrepMinutes: 15,
          addExclusions: ["油炸"],
        }),
      },
    );

    for (let turn = 1; turn <= 9; turn += 1) {
      const res = await ctx.request(
        `/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: `第 ${turn} 轮追问：还有什么快手菜？` }),
        },
      );
      expect(res.status).toBe(200);
      const events = parseSseEvents(await res.text());
      expect(events.some((e) => e.type === "done")).toBe(true);
    }

    const detail = (await (
      await ctx.request(`/api/v1/conversations/${conversation.id}`)
    ).json()) as { latestSummary: ContextSummary | null };
    expect(detail.latestSummary).not.toBeNull();

    const lastContext = capturedContexts[capturedContexts.length - 1]!;
    const systemMsgObj = lastContext.messages.find((m) => m.role === "system");
    const systemMsg =
      systemMsgObj && typeof systemMsgObj.content === "string"
        ? systemMsgObj.content
        : JSON.stringify(systemMsgObj);
    expect(systemMsg).toContain("花生");
    expect(systemMsg).toContain("香菜");
    expect(systemMsg).toContain('"maxPrepMinutes":15');
    expect(systemMsg).toContain("ContextSummary");

    const nonSystemMessages = lastContext.messages.filter(
      (m) => m.role !== "system",
    );
    expect(nonSystemMessages.length).toBeLessThanOrEqual(9);
  });
});
