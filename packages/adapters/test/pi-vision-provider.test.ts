import { describe, expect, it } from "vitest";
import {
  InMemorySecretStore,
  SAMPLE_JPEG_BYTES,
  SAMPLE_PNG_BYTES,
} from "@agent-meal/fakes";
import {
  createFakePiStreamFn,
  PiVisionIntakeProvider,
} from "../src/index.js";

describe("PiVisionIntakeProvider multi-image extraction (ADR 0018)", () => {
  it("sends all segmented receipt images as ordered image blocks with deduplication prompt", async () => {
    let capturedContent: unknown = null;
    const { streamFn } = createFakePiStreamFn((context) => {
      const firstUser = context.messages.find((m) => m.role === "user");
      capturedContent =
        firstUser && "content" in firstUser ? firstUser.content : null;
      return {
        text: JSON.stringify({
          purchasedAt: "2026-12-09",
          items: [
            {
              rawText: "鲜鸡蛋 12枚",
              name: "鸡蛋",
              category: "egg_dairy",
              quantity: 12,
              unit: "个",
              location: "fridge",
              estimatedShelfLifeDays: 14,
              confidence: 0.95,
              isFood: true,
            },
            {
              rawText: "猪排骨 500g",
              name: "猪排骨",
              category: "meat",
              quantity: 500,
              unit: "g",
              location: "freezer",
              estimatedShelfLifeDays: 30,
              confidence: 0.92,
              isFood: true,
            },
          ],
        }),
      };
    });

    const provider = new PiVisionIntakeProvider(new InMemorySecretStore(), {
      streamFn,
      visionTimeoutMs: 5_000,
    });

    const result = (await provider.extractReceipt({
      bytes: SAMPLE_JPEG_BYTES,
      mimeType: "image/jpeg",
      images: [
        { bytes: SAMPLE_JPEG_BYTES, mimeType: "image/jpeg" },
        { bytes: SAMPLE_PNG_BYTES, mimeType: "image/png" },
      ],
      sourceType: "receipt_photo",
    })) as { items: Array<{ name: string }> };

    expect(result.items.map((i) => i.name)).toEqual(["鸡蛋", "猪排骨"]);

    expect(Array.isArray(capturedContent)).toBe(true);
    const blocks = capturedContent as Array<{ type: string; text?: string; mimeType?: string }>;
    expect(blocks).toHaveLength(3);
    expect(blocks[0]?.type).toBe("text");
    expect(blocks[0]?.text).toContain("共 2 张图片");
    expect(blocks[0]?.text).toContain("去除");
    expect(blocks[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(blocks[2]).toMatchObject({ type: "image", mimeType: "image/png" });
  });

  it("applies provider-agnostic low reasoning, concise prompt guidance, and 16384 maxTokens across providers (ADR 0027)", async () => {
    const validResponse = JSON.stringify({ purchasedAt: null, items: [] });

    for (const providerKind of [
      "openai_compatible",
      "deepseek",
      "gemini",
      "anthropic",
    ] as const) {
      const secretStore = new InMemorySecretStore();
      secretStore.saveProviderSettings({
        provider: providerKind,
        baseUrl:
          providerKind === "openai_compatible"
            ? "https://api.example.com/v1"
            : null,
        chatModel: "step-5",
        visionModel: "step-5",
        apiKey: "test-key",
        visionProvider: null,
        visionBaseUrl: null,
        visionApiKey: null,
        updatedAt: "2026-12-15T00:00:00.000Z",
      });

      let capturedModelMaxTokens: number | undefined;
      let capturedOptions: Record<string, unknown> | undefined;
      let capturedSystemPrompt = "";

      const { streamFn: baseStreamFn } = createFakePiStreamFn((context) => {
        const systemMsg = context.messages.find((m) => m.role === "system");
        capturedSystemPrompt =
          systemMsg && "content" in systemMsg
            ? typeof systemMsg.content === "string"
              ? systemMsg.content
              : JSON.stringify(systemMsg.content)
            : "";
        return { text: validResponse };
      });

      const provider = new PiVisionIntakeProvider(secretStore, {
        streamFn: (model, context, options) => {
          capturedModelMaxTokens = model.maxTokens;
          capturedOptions = options as Record<string, unknown> | undefined;
          return baseStreamFn(model, context, options);
        },
        visionTimeoutMs: 5_000,
      });

      await provider.extractReceipt({
        bytes: SAMPLE_JPEG_BYTES,
        mimeType: "image/jpeg",
        sourceType: "receipt_photo",
      });

      expect(capturedModelMaxTokens).toBe(16_384);
      expect(capturedOptions?.maxTokens).toBe(16_384);
      expect(capturedOptions?.reasoning).toBe("low");
      expect(capturedSystemPrompt).toContain("极简思考");

      if (
        providerKind === "openai_compatible" ||
        providerKind === "deepseek"
      ) {
        expect(capturedOptions?.samplingParams).toEqual({
          response_format: { type: "json_object" },
          reasoning_effort: "low",
        });
      } else {
        expect(capturedOptions?.samplingParams).toBeUndefined();
      }
    }
  });
});
