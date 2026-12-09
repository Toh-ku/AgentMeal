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
});
