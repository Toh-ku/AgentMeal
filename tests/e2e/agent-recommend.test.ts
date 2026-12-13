import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Conversation } from "@agent-meal/protocol";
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

describe("E2E-AGENT-RECOMMEND", () => {
  it("calls inventory/expiring/meal_log tools via real pi-agent-core loop and prioritizes expiring items while avoiding recent repeats", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-rec-"));
    const { streamFn, capturedContexts } = createFakePiStreamFn([
      {
        toolCalls: [
          {
            id: "tc_1",
            name: "inventory_list_expiring",
            arguments: { withinDays: 3, includeExpired: true },
          },
          {
            id: "tc_2",
            name: "inventory_search",
            arguments: { status: "active" },
          },
          {
            id: "tc_3",
            name: "meal_log_recent",
            arguments: { days: 5 },
          },
        ],
      },
      {
        textChunks: [
          "根据您冰箱里 2 天内临期的西红柿和现有的鸡蛋，",
          "且避开您昨天刚吃过的青椒肉丝，推荐今晚做「番茄滑蛋」。",
        ],
      },
    ]);

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-06T10:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await ctx.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "西红柿",
        category: "vegetable",
        quantity: 3,
        unit: "个",
        location: "fridge",
        expiresAt: "2026-12-08T00:00:00.000Z",
      }),
    });
    await ctx.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "鸡蛋",
        category: "egg_dairy",
        quantity: 6,
        unit: "个",
        location: "fridge",
        expiresAt: "2026-12-20T00:00:00.000Z",
      }),
    });
    await ctx.request("/api/v1/meal-logs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mealDate: "2026-12-05T18:00:00.000Z",
        mealSlot: "dinner",
        title: "青椒肉丝",
      }),
    });

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "今晚吃什么" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    const msgRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "今晚吃什么？" }),
      },
    );
    expect(msgRes.status).toBe(200);
    const events = parseSseEvents(await msgRes.text());

    const toolStarts = events
      .filter((e) => e.type === "tool_start")
      .map((e) => e.toolName);
    expect(toolStarts).toEqual([
      "inventory_list_expiring",
      "inventory_search",
      "meal_log_recent",
    ]);

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.content).toContain("番茄滑蛋");
      expect(doneEvent.content).toContain("西红柿");
    }

    const firstSystem = capturedContexts[0]?.messages.find(
      (m) => m.role === "system",
    );
    expect(JSON.stringify(firstSystem)).toContain("西红柿");
    expect(JSON.stringify(firstSystem)).toContain("青椒肉丝");
  });
});
