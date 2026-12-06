/**
 * DeepSeek 视觉能力专项诊断脚本（不硬编码密钥，仅读取环境变量 AGENTMEAL_MODEL_API_KEY）。
 *
 * 用法：
 *   $env:AGENTMEAL_MODEL_API_KEY="sk-..."
 *   npx tsx scripts/diagnose-deepseek-vision.ts --image .\path\to\sanitized-receipt.png
 */
import fs from "node:fs";
import path from "node:path";
import { PiVisionIntakeProvider } from "../packages/adapters/src/index.js";
import { redactString, type SecretStore } from "../packages/core/src/index.js";

const apiKey = process.env.AGENTMEAL_MODEL_API_KEY?.trim();
if (!apiKey) {
  console.error("缺少环境变量 AGENTMEAL_MODEL_API_KEY。");
  process.exit(1);
}

const imageArgIdx = process.argv.indexOf("--image");
const imagePath = imageArgIdx >= 0 ? process.argv[imageArgIdx + 1] : undefined;
if (!imagePath || !fs.existsSync(imagePath)) {
  console.error("请传入有效图片路径：--image <path>");
  process.exit(1);
}

const baseUrl = (
  process.env.AGENTMEAL_BASE_URL?.trim() || "https://api.deepseek.com"
).replace(/\/$/, "");
const visionModel =
  process.env.AGENTMEAL_VISION_MODEL?.trim() || "deepseek-flash";

const bytes = fs.readFileSync(imagePath);
const ext = path.extname(imagePath).toLowerCase();
const mime =
  ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
const b64 = bytes.toString("base64");

console.log(
  `[Info] baseUrl=${baseUrl}, visionModel=${visionModel}, image=${path.basename(imagePath)} (${bytes.byteLength} bytes, ${mime})`,
);

console.log("\n=== Probe 1: GET /models ===");
try {
  const res = await fetch(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const text = redactString(await res.text());
  console.log(`status=${res.status}`, text.slice(0, 600));
} catch (err) {
  console.error("Probe 1 failed:", redactString(String(err)));
}

const promptText =
  '请从图片提取食品条目并仅输出合法 JSON：{"purchasedAt":null,"items":[{"rawText":"原文","name":"食材名","quantity":1,"unit":"份","isFood":true}]}。忽略姓名、电话、地址、支付号。';

async function runRawProbe(
  label: string,
  extraBody: Record<string, unknown>,
): Promise<void> {
  console.log(`\n=== ${label} ===`);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: visionModel,
        stream: false,
        temperature: 0.1,
        max_tokens: 4096,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptText },
              {
                type: "image_url",
                image_url: { url: `data:${mime};base64,${b64}` },
              },
            ],
          },
        ],
        ...extraBody,
      }),
    });
    const raw = redactString(await res.text());
    if (!res.ok) {
      console.log(`status=${res.status} error:`, raw.slice(0, 500));
      return;
    }
    const json = JSON.parse(raw) as {
      model?: string;
      usage?: unknown;
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
        };
      }>;
    };
    const choice = json.choices?.[0];
    const content = choice?.message?.content ?? "";
    const reasoning = choice?.message?.reasoning_content ?? "";
    let jsonValid = false;
    let jsonErr = "";
    try {
      const cleaned = content.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
      JSON.parse(cleaned);
      jsonValid = true;
    } catch (e) {
      jsonErr = e instanceof Error ? e.message : String(e);
    }
    console.log({
      status: res.status,
      responseModel: json.model,
      finishReason: choice?.finish_reason,
      usage: json.usage,
      contentLen: content.length,
      reasoningLen: reasoning.length,
      jsonValid,
      jsonErr: jsonErr || undefined,
      contentPreview: content.slice(0, 300),
    });
  } catch (err) {
    console.error(`${label} threw:`, redactString(String(err)));
  }
}

await runRawProbe("Probe 2: raw non-stream (default)", {});
await runRawProbe("Probe 3: raw non-stream (reasoning_effort=low + json_object)", {
  thinking: { type: "enabled" },
  reasoning_effort: "low",
  response_format: { type: "json_object" },
});

console.log("\n=== Probe 4: PiVisionIntakeProvider ===");
try {
  const secretStore: SecretStore = {
    getProviderSettings: () => ({
      provider: "deepseek",
      baseUrl,
      chatModel: "deepseek-chat",
      visionModel,
      apiKey,
      visionProvider: null,
      visionBaseUrl: null,
      visionApiKey: null,
      updatedAt: null,
    }),
    saveProviderSettings: () => {},
  };
  const provider = new PiVisionIntakeProvider(secretStore);
  const extracted = await provider.extractReceipt({
    bytes,
    mimeType: mime,
    sourceType: "receipt_photo",
  });
  console.log(
    "Probe 4 SUCCESS:",
    redactString(JSON.stringify(extracted)).slice(0, 500),
  );
} catch (err) {
  console.error(
    "Probe 4 threw:",
    redactString(err instanceof Error ? err.message : String(err)),
  );
}
