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
  FakeWebhookSender,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "../../../packages/fakes/src/index.js";
import {
  createServerApp,
  startHttpServer,
} from "../../../apps/server/src/index.js";
import { countToolResultsAfterLastUser } from "./sse.js";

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

  // Track turn step within each user prompt using toolResult count after latest user message
  const { streamFn } = createFakePiStreamFn(
    (context): ScriptedAssistantTurn => {
      const msgs = context.messages as ReadonlyArray<{
        role?: string;
        content?: unknown;
      }>;
      const userText = extractLatestUserText(msgs);
      const toolResultsAfterUser = countToolResultsAfterLastUser(msgs);

      if (userText.includes("慢速测试停止")) {
        return {
          textChunks: [
            "停止前已输出前半段。",
            "这段延迟输出应该被停止拦截。",
            "尾巴内容不应出现。",
          ],
          chunkDelayMs: 900,
        };
      }

      if (userText.includes("慢速")) {
        const tag = userText.includes("规划A方案")
          ? "方案A专属结论"
          : userText.includes("重载续流")
            ? "重载续流完整结论"
            : "附带15分钟快手步骤";
        return {
          textChunks: [
            "第一阶段：正在分析冰箱库存。",
            "第二阶段：推荐番茄滑蛋。",
            `第三阶段：${tag}。`,
          ],
          chunkDelayMs: 450,
        };
      }

      if (userText.includes("待买") || userText.includes("加购")) {
        if (toolResultsAfterUser === 0) {
          return {
            toolCalls: [
              {
                id: "tc_shop_propose",
                name: "shopping_list_propose_add",
                arguments: {
                  items: [
                    { name: "西红柿", quantity: 500, unit: "g" },
                    { name: "鲜牛奶", quantity: 1, unit: "盒" },
                  ],
                  reason: "今晚晚餐与明天早餐补货",
                },
              },
            ],
          };
        }
        return {
          text: "已为你生成加入待买清单的待确认卡片（西红柿、鲜牛奶），点击确认后即会写入待买清单。",
        };
      }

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

  const skipBootstrap = process.env.E2E_SKIP_BOOTSTRAP === "1";

  const ctx = createServerApp({
    dataDir,
    webDistDir,
    secretsMasterKey: TEST_SECRETS_MASTER_KEY,
    bootstrapAdmin: skipBootstrap
      ? undefined
      : {
          username: "e2e_admin",
          password: "E2eAdminPassword123!",
        },
    visionProvider: new FakeVisionIntakeProvider(),
    webhookSender: new FakeWebhookSender(),
    piStreamFn: streamFn,
    clock: new FakeClock("2026-12-06T12:00:00.000Z"),
    ids: new SequentialIdGenerator(),
  });

  await ctx.ready;

  if (!skipBootstrap) {
    // Pre-configure shared admin DeepSeek settings (redacted) so chat banner doesn't distract tests
    const adminUser = ctx.controlRepo.findUserByUsername("e2e_admin")!;
    ctx.adminService.updateSharedProviderSettings(adminUser, {
      provider: "deepseek",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKey: "sk-e2e-fake-key-12345678",
    });
  }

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
