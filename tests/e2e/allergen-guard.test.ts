import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Conversation, PendingAction } from "@agent-meal/protocol";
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

describe("E2E-ALLERGEN-GUARD", () => {
  it("deterministically blocks allergen PendingAction proposals and records allergen.blocked audit event", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-alg-"));

    const { streamFn } = createFakePiStreamFn([
      {
        toolCalls: [
          {
            id: "tc_bad_peanut",
            name: "meal_log_propose_record",
            arguments: {
              mealDate: "2026-12-06T18:00:00.000Z",
              mealSlot: "dinner",
              title: "宫保鸡丁",
              usedItems: [
                { itemId: null, name: "花生米", quantity: 30, unit: "g" },
              ],
            },
          },
        ],
      },
      {
        text: "抱歉，我刚才忽略了您的过敏原，已改为您推荐清炒西红柿鸡蛋。",
      },
    ]);

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-06T18:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await ctx.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allergens: ["花生"] }),
    });

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "过敏拦截" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    const res = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "我想吃宫保鸡丁" }),
      },
    );
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.pendingActions).toHaveLength(0);
    }

    const detail = (await (
      await ctx.request(`/api/v1/conversations/${conversation.id}`)
    ).json()) as { pendingActions: PendingAction[] };
    expect(detail.pendingActions).toHaveLength(0);

    const audits = ctx.auditRepo.listRecent(20);
    expect(audits.some((a) => a.eventType === "allergen.blocked")).toBe(true);
  });
});
