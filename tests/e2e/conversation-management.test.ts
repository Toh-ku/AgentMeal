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

describe("E2E-CONVERSATION-MGMT", () => {
  it("auto-writes conversation title from content and supports rename, archive, restore, and cascade delete", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-conv-"));

    const { streamFn } = createFakePiStreamFn([
      { text: "建议做番茄滑蛋和蒜蓉生菜，15 分钟内可完成。" },
      { text: "好的，已为你保留清淡口味偏好。" },
      { text: "欢迎回来，继续为你推荐晚餐。" },
    ]);

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-07T09:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 1. Create conversation with default title
    const createRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(createRes.status).toBe(201);
    const { conversation } = (await createRes.json()) as {
      conversation: Conversation;
    };
    expect(conversation.title).toBe("今天吃什么");
    expect(conversation.archivedAt).toBeNull();

    // 2. First message auto-writes the title and returns it in SSE done event
    const msgRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "今晚 2 人吃什么？20 分钟内搞定，优先消耗临期食材。",
        }),
      },
    );
    expect(msgRes.status).toBe(200);
    const events = parseSseEvents(await msgRes.text());
    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.conversationTitle).toBe("今晚 2 人吃什么？20 分钟内搞定");
    }

    const detailAfterFirst = (await (
      await ctx.request(`/api/v1/conversations/${conversation.id}`)
    ).json()) as { conversation: Conversation };
    expect(detailAfterFirst.conversation.title).toBe(
      "今晚 2 人吃什么？20 分钟内搞定",
    );

    // 3. Manual rename persists and is not overwritten by subsequent messages
    const renameRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "周一快手晚餐计划" }),
      },
    );
    expect(renameRes.status).toBe(200);
    const { conversation: renamed } = (await renameRes.json()) as {
      conversation: Conversation;
    };
    expect(renamed.title).toBe("周一快手晚餐计划");

    const secondMsgRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "我想换个更清淡的做法" }),
      },
    );
    expect(secondMsgRes.status).toBe(200);
    const secondEvents = parseSseEvents(await secondMsgRes.text());
    expect(secondEvents.some((e) => e.type === "done")).toBe(true);
    const detailAfterSecond = (await (
      await ctx.request(`/api/v1/conversations/${conversation.id}`)
    ).json()) as { conversation: Conversation };
    expect(detailAfterSecond.conversation.title).toBe("周一快手晚餐计划");

    // 4. Archive conversation and verify list filtering
    const archiveRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      },
    );
    expect(archiveRes.status).toBe(200);
    const { conversation: archived } = (await archiveRes.json()) as {
      conversation: Conversation;
    };
    expect(archived.archivedAt).not.toBeNull();

    const activeList = (await (
      await ctx.request("/api/v1/conversations")
    ).json()) as { conversations: Conversation[] };
    expect(activeList.conversations).toHaveLength(0);

    const archivedList = (await (
      await ctx.request("/api/v1/conversations?archivedOnly=true")
    ).json()) as { conversations: Conversation[] };
    expect(archivedList.conversations).toHaveLength(1);
    expect(archivedList.conversations[0]?.id).toBe(conversation.id);

    const allList = (await (
      await ctx.request("/api/v1/conversations?includeArchived=true")
    ).json()) as { conversations: Conversation[] };
    expect(allList.conversations).toHaveLength(1);

    // 5. Sending a message to an archived conversation automatically restores it
    const restoreViaMsgRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "继续帮我推荐" }),
      },
    );
    expect(restoreViaMsgRes.status).toBe(200);
    const restoreEvents = parseSseEvents(await restoreViaMsgRes.text());
    expect(restoreEvents.some((e) => e.type === "done")).toBe(true);
    const activeAfterRestore = (await (
      await ctx.request("/api/v1/conversations")
    ).json()) as { conversations: Conversation[] };
    expect(activeAfterRestore.conversations).toHaveLength(1);
    expect(activeAfterRestore.conversations[0]?.archivedAt).toBeNull();

    // 6. Delete conversation and verify 404 afterwards
    const delRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}`,
      { method: "DELETE" },
    );
    expect(delRes.status).toBe(200);

    const missingRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}`,
    );
    expect(missingRes.status).toBe(404);
  });
});
