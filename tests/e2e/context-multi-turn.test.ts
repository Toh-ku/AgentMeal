import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Conversation, WorkingContext } from "@agent-meal/protocol";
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

describe("E2E-CONTEXT-MULTI-TURN", () => {
  it("persists and injects WorkingContext constraints & rejected candidates across 3 consecutive turns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-mt-"));

    const { streamFn, capturedContexts } = createFakePiStreamFn([
      {
        toolCalls: [
          {
            id: "tc_1",
            name: "working_context_patch",
            arguments: {
              mealSlot: "dinner",
              maxPrepMinutes: 15,
              upsertCandidates: [
                {
                  id: "cand_1",
                  title: "辣炒白菜",
                  usedItemIds: [],
                  missingItems: [],
                  estMinutes: 12,
                  status: "proposed",
                },
              ],
            },
          },
        ],
      },
      { text: "15 分钟快手菜推荐「辣炒白菜」。" },
      {
        toolCalls: [
          {
            id: "tc_2",
            name: "working_context_patch",
            arguments: {
              addExclusions: ["辣"],
              upsertCandidates: [
                {
                  id: "cand_1",
                  title: "辣炒白菜",
                  usedItemIds: [],
                  missingItems: [],
                  estMinutes: 12,
                  status: "rejected",
                },
                {
                  id: "cand_2",
                  title: "蒜蓉油麦菜",
                  usedItemIds: [],
                  missingItems: [],
                  estMinutes: 10,
                  status: "proposed",
                },
              ],
            },
          },
        ],
      },
      { text: "好的不吃辣，推荐「蒜蓉油麦菜」。" },
      { text: "避开辣炒白菜与辣口，推荐 10 分钟清淡的「番茄蛋花汤」。" },
    ]);

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-06T17:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "多轮收敛" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    for (const prompt of ["今晚只有 15 分钟", "不要辣", "换一个"]) {
      const res = await ctx.request(
        `/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: prompt }),
        },
      );
      expect(res.status).toBe(200);
      const evs = parseSseEvents(await res.text());
      expect(evs.some((e) => e.type === "done")).toBe(true);
    }

    const detail = (await (
      await ctx.request(`/api/v1/conversations/${conversation.id}`)
    ).json()) as { workingContext: WorkingContext };

    expect(detail.workingContext.mealSlot).toBe("dinner");
    expect(detail.workingContext.maxPrepMinutes).toBe(15);
    expect(detail.workingContext.exclusions).toContain("辣");
    expect(
      detail.workingContext.candidates.find((c) => c.id === "cand_1")?.status,
    ).toBe("rejected");

    const turn3Context = capturedContexts[capturedContexts.length - 1]!;
    const turn3SystemObj = turn3Context.messages.find((m) => m.role === "system");
    const turn3System =
      turn3SystemObj && typeof turn3SystemObj.content === "string"
        ? turn3SystemObj.content
        : JSON.stringify(turn3SystemObj);
    expect(turn3System).toContain('"maxPrepMinutes":15');
    expect(turn3System).toContain("辣炒白菜");
    expect(turn3System).toContain("rejected");

    const patchRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/working-context`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ removeExclusions: ["辣"] }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      workingContext: WorkingContext;
    };
    expect(patched.workingContext.exclusions).not.toContain("辣");
  });
});
