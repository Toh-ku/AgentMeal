import { normalizeContext } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ReceiptSourceType } from "@agent-meal/protocol";
import type {
  SecretStore,
  VisionIntakeProvider,
  VisionReceiptImageInput,
} from "@agent-meal/core";
import {
  dispatchPiStreamSimple,
  resolvePiModelConfig,
} from "./model-factory.js";

const RECEIPT_EXTRACTION_SYSTEM_PROMPT = [
  "你是一名食材小票与生鲜订单截图结构化提取助手。",
  "请仅输出严格合法的 JSON 对象（不要输出任何解释或多余文本，字符串值内不要出现英文双引号，用中文引号或省略），格式如下：",
  '{"purchasedAt":"YYYY-MM-DD 或 null","items":[{"rawText":"原文行","name":"标准食材名","category":"vegetable|meat|seafood|egg_dairy|fruit|grain|condiment|snack|non_food|other","quantity":1,"unit":"个|g|kg|盒|袋|瓶|L|份","location":"fridge|freezer|pantry","estimatedShelfLifeDays":7,"confidence":0.9,"isFood":true}]}',
  "安全与隐私规则：",
  "1. 严格忽略并丢弃图片中的收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号，绝不写入任何字段。",
  "2. 对购物袋、配送费、满减优惠、纸巾等非食品项，若列出则必须标记 isFood=false。",
  "3. 无法确定保质期时 estimatedShelfLifeDays 填 null。",
  "4. 若同时提供多张分段拍摄的图片，它们属于同一张超长小票或长订单，请按顺序合并提取全部食材，并自动去除相邻图片衔接处重叠拍摄的重复条目（切勿重复计入）。",
].join("\n");

function formatJsonErrorSnippet(text: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const posMatch = msg.match(/position\s+(\d+)/i);
  if (!posMatch) {
    return `${msg} (sample=${text.slice(0, 120)})`;
  }
  const pos = Number(posMatch[1]);
  const snippet = text.slice(
    Math.max(0, pos - 40),
    Math.min(text.length, pos + 40),
  );
  return `${msg} | near: ${snippet}`;
}

export function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;

  const tryParse = (
    text: string,
  ): { ok: true; value: unknown } | { ok: false; err: unknown } => {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (err) {
      return { ok: false, err };
    }
  };

  const direct = tryParse(candidate);
  if (direct.ok) return direct.value;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = candidate.slice(start, end + 1);
    const slicedRes = tryParse(sliced);
    if (slicedRes.ok) return slicedRes.value;

    const repaired = sliced
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/}\s*\r?\n?\s*{/g, "},{");
    const repairedRes = tryParse(repaired);
    if (repairedRes.ok) return repairedRes.value;

    throw new Error(
      `视觉模型 JSON 解析失败: ${formatJsonErrorSnippet(repaired, repairedRes.err)}`,
    );
  }

  throw new Error(`视觉模型未返回可解析 JSON: ${trimmed.slice(0, 160)}`);
}

export const DEFAULT_VISION_TIMEOUT_MS = 60_000;

export interface PiVisionIntakeProviderOptions {
  visionTimeoutMs?: number;
  streamFn?: StreamFn;
}

function resolveVisionTimeoutMs(
  override: number | undefined,
  envVar: string | undefined,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const parsed = envVar ? Number(envVar) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return DEFAULT_VISION_TIMEOUT_MS;
}

export class PiVisionIntakeProvider implements VisionIntakeProvider {
  private readonly visionTimeoutMs: number;
  private readonly streamFn?: StreamFn;

  constructor(
    private readonly secretStore: SecretStore,
    options?: PiVisionIntakeProviderOptions,
  ) {
    this.visionTimeoutMs = resolveVisionTimeoutMs(
      options?.visionTimeoutMs,
      process.env.AGENTMEAL_VISION_TIMEOUT_MS,
    );
    this.streamFn = options?.streamFn;
  }

  async extractReceipt(input: {
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    images?: VisionReceiptImageInput[];
    sourceType: ReceiptSourceType;
    signal?: AbortSignal;
  }): Promise<unknown> {
    const { model, apiKey } = resolvePiModelConfig(this.secretStore, "vision");
    if (!this.streamFn && !apiKey) {
      throw new Error(
        "未配置模型 API Key，请先在设置中配置 DeepSeek 或兼容 Provider 密钥。",
      );
    }

    const imageList: VisionReceiptImageInput[] =
      input.images && input.images.length > 0
        ? input.images
        : [{ bytes: input.bytes, mimeType: input.mimeType }];

    const userPrompt =
      imageList.length > 1
        ? input.sourceType === "app_order_screenshot"
          ? `以下共 ${imageList.length} 张图片属于同一笔生鲜/买菜 App 长订单的连续截图，请按顺序联合提取全部食品食材并自动去除重叠部分的重复商品行，输出严格合法 JSON。`
          : `以下共 ${imageList.length} 张图片属于同一张超长超市小票的分段照片，请按顺序联合提取全部食品食材并自动去除相邻照片衔接处重叠的重复商品行，输出严格合法 JSON。`
        : input.sourceType === "app_order_screenshot"
          ? "请从这张生鲜/买菜 App 订单截图中提取全部食品食材清单并输出严格合法 JSON。"
          : "请从这张超市小票照片中提取全部食品食材清单并输出严格合法 JSON。";

    const context = normalizeContext({
      systemPrompt: RECEIPT_EXTRACTION_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: userPrompt,
            },
            ...imageList.map((img) => ({
              type: "image" as const,
              data: Buffer.from(img.bytes).toString("base64"),
              mimeType: img.mimeType,
            })),
          ],
          timestamp: Date.now(),
        },
      ],
    });

    const samplingParams =
      model.api === "openai-completions"
        ? {
            response_format: { type: "json_object" },
            ...(model.provider === "deepseek"
              ? {
                  thinking: { type: "enabled" },
                  reasoning_effort: "low",
                }
              : {}),
          }
        : undefined;

    const timeoutController = new AbortController();
    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
        reject(new Error("视觉模型识别超时 (timeout)"));
      }, this.visionTimeoutMs);
      timeoutTimer.unref?.();
    });

    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, timeoutController.signal])
      : timeoutController.signal;

    const streamOptions = {
      apiKey,
      temperature: 0.1,
      maxTokens: 8192,
      signal: combinedSignal,
      ...(samplingParams ? { samplingParams } : {}),
    };

    const stream = this.streamFn
      ? await Promise.resolve(this.streamFn(model, context, streamOptions))
      : dispatchPiStreamSimple(model, context, streamOptions);

    let finalMsg;
    try {
      finalMsg = await Promise.race([stream.result(), timeoutPromise]);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }

    if (timedOut) {
      throw new Error("视觉模型识别超时 (timeout)");
    }
    if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") {
      throw new Error(finalMsg.errorMessage ?? "视觉模型识别请求失败");
    }

    const rawText = finalMsg.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");

    if (!rawText.trim()) {
      const blockTypes = finalMsg.content.map((b) => b.type).join(",") || "none";
      throw new Error(
        `视觉模型返回空文本 (stopReason=${finalMsg.stopReason}, blocks=${blockTypes})`,
      );
    }

    return extractJsonObject(rawText);
  }
}
