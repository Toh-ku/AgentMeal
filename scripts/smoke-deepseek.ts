/**
 * 真实 DeepSeek API 手工冒烟脚本（不硬编码任何密钥）。
 *
 * 用法：
 *   $env:AGENTMEAL_MODEL_API_KEY="sk-..."
 *   npx tsx scripts/smoke-deepseek.ts
 *   npx tsx scripts/smoke-deepseek.ts --image .\path\to\sanitized-receipt.jpg
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServerApp } from "../apps/server/src/index.js";
import { redactString } from "../packages/core/src/index.js";

const apiKey = process.env.AGENTMEAL_MODEL_API_KEY?.trim();
if (!apiKey) {
  console.error(
    "缺少环境变量 AGENTMEAL_MODEL_API_KEY。请先设置您的 DeepSeek API Key 后重试。",
  );
  process.exit(1);
}

const imageArgIdx = process.argv.indexOf("--image");
const imagePath = imageArgIdx >= 0 ? process.argv[imageArgIdx + 1] : undefined;
const chatModel = process.env.AGENTMEAL_CHAT_MODEL?.trim() || "deepseek-chat";
const visionModel =
  process.env.AGENTMEAL_VISION_MODEL?.trim() || "deepseek-flash";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-smoke-"));
const ctx = createServerApp({ dataDir: tempDir });

try {
  const settingsRes = await ctx.app.request("/api/v1/settings/provider", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: "deepseek",
      chatModel,
      visionModel,
      apiKey,
    }),
  });
  console.log("[1/3] Provider configured:", await settingsRes.json());

  if (imagePath) {
    const bytes = fs.readFileSync(imagePath);
    const ext = path.extname(imagePath).toLowerCase();
    const mime =
      ext === ".png"
        ? "image/png"
        : ext === ".webp"
          ? "image/webp"
          : "image/jpeg";
    const form = new FormData();
    form.append(
      "file",
      new File([bytes], path.basename(imagePath), { type: mime }),
    );
    form.append("sourceType", "receipt_photo");
    const draftRes = await ctx.app.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: form,
    });
    const draftText = redactString(await draftRes.text());
    console.log(`[2/3] Vision draft status=${draftRes.status}:`, draftText);
    if (draftRes.status === 201) {
      const { draft } = JSON.parse(draftText) as {
        draft: {
          id: string;
          items: Array<{
            id: string;
            name: string;
            category: string;
            quantity: number;
            unit: string;
            location: "fridge" | "freezer" | "pantry";
            expiresAt: string | null;
            selected: boolean;
          }>;
        };
      };
      const confirmRes = await ctx.app.request(
        `/api/v1/intake-drafts/${draft.id}/confirm`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            items: draft.items.map((item) => ({
              id: item.id,
              name: item.name,
              category: item.category,
              quantity: item.quantity,
              unit: item.unit,
              location: item.location,
              expiresAt: item.expiresAt,
              selected: item.selected,
            })),
          }),
        },
      );
      console.log(
        `[2.5/3] Confirmed draft status=${confirmRes.status}:`,
        redactString(await confirmRes.text()),
      );
    } else {
      try {
        const errJson = JSON.parse(draftText) as {
          error?: { details?: { draftId?: string } };
        };
        const failedDraftId = errJson.error?.details?.draftId;
        if (failedDraftId) {
          const detailRes = await ctx.app.request(
            `/api/v1/intake-drafts/${failedDraftId}`,
          );
          const detailJson = (await detailRes.json()) as {
            draft?: { status?: string; errorSummary?: string | null };
          };
          console.log(
            "[2/3] Failed draft errorSummary:",
            redactString(detailJson.draft?.errorSummary ?? "无"),
          );
        }
      } catch {
        // ignore parse error
      }
    }
  } else {
    console.log("[2/3] 未传入 --image，跳过视觉小票识别，预置示例库存...");
    await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "西红柿",
        category: "vegetable",
        quantity: 3,
        unit: "个",
        location: "fridge",
        expiresAt: new Date(Date.now() + 2 * 86400_000).toISOString(),
      }),
    });
    await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "鸡蛋",
        category: "egg_dairy",
        quantity: 6,
        unit: "个",
        location: "fridge",
        expiresAt: new Date(Date.now() + 10 * 86400_000).toISOString(),
      }),
    });
  }

  const convRes = await ctx.app.request("/api/v1/conversations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "DeepSeek Smoke" }),
  });
  const { conversation } = (await convRes.json()) as {
    conversation: { id: string };
  };

  const msgRes = await ctx.app.request(
    `/api/v1/conversations/${conversation.id}/messages`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "帮我先查一下冰箱库存和临期食材，然后推荐今晚 20 分钟内能做的菜。",
      }),
    },
  );
  console.log(
    `[3/3] Chat SSE status=${msgRes.status}:\n`,
    redactString(await msgRes.text()),
  );
} finally {
  ctx.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
}
