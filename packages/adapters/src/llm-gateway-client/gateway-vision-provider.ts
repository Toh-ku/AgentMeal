import type { ReceiptSourceType } from "@agent-meal/protocol";
import type {
  VisionIntakeProvider,
  VisionReceiptImageInput,
} from "@agent-meal/core";
import type {
  GatewayCallMetadata,
  GatewayClient,
} from "./gateway-client.js";

const GATEWAY_VISION_SYSTEM_PROMPT = [
  "你是一名食材小票与生鲜订单截图结构化提取助手。",
  "请仅输出严格合法的 JSON 对象（不要输出任何解释或多余文本，字符串值内不要出现英文双引号，用中文引号或省略），格式如下：",
  '{"purchasedAt":"YYYY-MM-DD 或 null","items":[{"rawText":"原文行","name":"标准食材名","category":"vegetable|meat|seafood|egg_dairy|fruit|grain|condiment|snack|non_food|other","quantity":1,"unit":"个|g|kg|盒|袋|瓶|L|份","location":"fridge|freezer|pantry","estimatedShelfLifeDays":7,"confidence":0.9,"isFood":true}]}',
  "这是直接的图文提取任务，请保持极简思考并直接输出合法 JSON，不要展开冗长推理或逐项反复验算。",
  "安全与隐私规则：",
  "1. 严格忽略并丢弃图片中的收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号，绝不写入任何字段。",
  "2. 对购物袋、配送费、满减优惠、纸巾等非食品项，若列出则必须标记 isFood=false。",
  "3. 无法确定保质期时 estimatedShelfLifeDays 填 null。",
  "4. 若同时提供多张分段拍摄的图片，它们属于同一张超长小票或长订单，请按顺序合并提取全部食材，并自动去除相邻图片衔接处重叠拍摄的重复条目（切勿重复计入）。",
].join("\n");

export interface GatewayVisionIntakeProviderOptions {
  getMetadata?: () => GatewayCallMetadata | undefined;
  model?: string;
  visionTimeoutMs?: number;
}

export class GatewayVisionIntakeProvider implements VisionIntakeProvider {
  private readonly getMetadata?: () => GatewayCallMetadata | undefined;
  private readonly model?: string;
  private readonly visionTimeoutMs?: number;

  constructor(
    private readonly client: GatewayClient,
    options: GatewayVisionIntakeProviderOptions = {},
  ) {
    this.getMetadata = options.getMetadata;
    this.model = options.model;
    this.visionTimeoutMs = options.visionTimeoutMs;
  }

  async extractReceipt(input: {
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    images?: VisionReceiptImageInput[];
    sourceType: ReceiptSourceType;
    signal?: AbortSignal;
  }): Promise<unknown> {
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

    const response = await this.client.extractVision(
      {
        images: imageList.map((img) => ({
          data: Buffer.from(img.bytes).toString("base64"),
          mimeType: img.mimeType,
        })),
        sourceType: input.sourceType,
        systemPrompt: GATEWAY_VISION_SYSTEM_PROMPT,
        userPrompt,
        ...(this.model ? { model: this.model } : {}),
        temperature: 0.1,
        maxTokens: 16_384,
        samplingParams: {
          response_format: { type: "json_object" },
          reasoning_effort: "low",
        },
      },
      {
        metadata: this.getMetadata?.(),
        signal: input.signal,
        timeoutMs: this.visionTimeoutMs,
      },
    );

    if (typeof response.data === "string") {
      return JSON.parse(response.data);
    }
    return response.data;
  }
}
