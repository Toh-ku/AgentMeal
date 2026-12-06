import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFakePiStreamFn,
  type ScriptedAssistantTurn,
} from "../../../packages/adapters/src/index.js";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SequentialIdGenerator,
} from "../../../packages/fakes/src/index.js";
import {
  createServerApp,
  startHttpServer,
} from "../../../apps/server/src/index.js";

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

function findLatestToolItemId(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
  itemName: string,
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "toolResult") continue;
    const raw = Array.isArray(msg.content)
      ? msg.content
          .map((p) =>
            p && typeof p === "object" && "text" in p
              ? String((p as { text: unknown }).text)
              : "",
          )
          .join("")
      : typeof msg.content === "string"
        ? msg.content
        : "";
    try {
      const parsed = JSON.parse(raw) as {
        items?: Array<{ id?: string; name?: string }>;
      };
      const match = parsed.items?.find((it) => it.name === itemName);
      if (match?.id) return match.id;
    } catch {
      // ignore non-json
    }
  }
  return null;
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-web-e2e-"));
  const webDistDir = path.resolve("apps/web/dist");
  const lanPassphrase = process.env.E2E_LAN_PASSPHRASE?.trim();

  // Track turn step within each user prompt using toolResult count after latest user message
  const { streamFn } = createFakePiStreamFn(
    (context): ScriptedAssistantTurn => {
      const msgs = context.messages as ReadonlyArray<{
        role?: string;
        content?: unknown;
      }>;
      const userText = extractLatestUserText(msgs);

      let lastUserIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i]?.role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      const toolResultsAfterUser = msgs
        .slice(lastUserIdx + 1)
        .filter((m) => m.role === "toolResult").length;

      if (userText.includes("就做") || userText.includes("采纳")) {
        if (toolResultsAfterUser === 0) {
          return {
            toolCalls: [
              {
                id: "tc_adopt_search",
                name: "inventory_search",
                arguments: { query: "鸡蛋" },
              },
            ],
          };
        }
        if (toolResultsAfterUser === 1) {
          const eggId = findLatestToolItemId(msgs, "鸡蛋") ?? "inv_unknown";
          return {
            toolCalls: [
              {
                id: "tc_adopt_consume",
                name: "inventory_propose_consume",
                arguments: {
                  mealTitle: "番茄滑蛋",
                  items: [
                    {
                      itemId: eggId,
                      deltaQty: 2,
                      reason: "做番茄滑蛋消耗 2 个鸡蛋",
                    },
                  ],
                },
              },
              {
                id: "tc_adopt_meal",
                name: "meal_log_propose_record",
                arguments: {
                  mealDate: "2026-12-06T18:30:00.000Z",
                  mealSlot: "dinner",
                  title: "番茄滑蛋",
                  usedItems: [
                    { itemId: eggId, name: "鸡蛋", quantity: 2, unit: "个" },
                  ],
                },
              },
            ],
          };
        }
        return {
          text: "已为你生成「扣减鸡蛋 2 个」和「记录晚餐：番茄滑蛋」的待确认卡片，请点击确认生效。",
        };
      }

      // Default recommendation turn
      if (toolResultsAfterUser === 0) {
        return {
          toolCalls: [
            {
              id: "tc_rec_expiring",
              name: "inventory_list_expiring",
              arguments: { withinDays: 3, includeExpired: true },
            },
            {
              id: "tc_rec_wc",
              name: "working_context_patch",
              arguments: {
                mealSlot: "dinner",
                servings: 2,
                maxPrepMinutes: 20,
                addExclusions: ["辣"],
              },
            },
          ],
        };
      }
      return {
        text: "已结合库存与临期情况，推荐今晚 2 人做 **番茄滑蛋**（约 15 分钟，清淡不辣），可优先消耗临期西红柿与库存鸡蛋。",
      };
    },
  );

  const ctx = createServerApp({
    dataDir,
    webDistDir,
    lanAuth: lanPassphrase
      ? { enabled: true, passphrase: lanPassphrase }
      : undefined,
    visionProvider: new FakeVisionIntakeProvider(),
    piStreamFn: streamFn,
    clock: new FakeClock("2026-12-06T12:00:00.000Z"),
    ids: new SequentialIdGenerator(),
  });

  // Pre-configure a dummy API key status (redacted) so the chat banner doesn't distract tests
  await ctx.app.request("/api/v1/settings/provider", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      ...(lanPassphrase
        ? { Authorization: `Bearer ${lanPassphrase}` }
        : {}),
    },
    body: JSON.stringify({
      provider: "deepseek",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKey: "sk-e2e-fake-key-12345678",
    }),
  });

  const httpServer = await startHttpServer(ctx.app, {
    hostname: "127.0.0.1",
    port: Number(process.env.E2E_PORT ?? "0"),
  });
  console.log(`READY ${httpServer.port}`);

  const shutdown = () => {
    httpServer.close();
    ctx.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

void main();
