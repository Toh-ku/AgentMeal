import { describe, expect, it } from "vitest";
import {
  compressReceiptImage,
  computeTargetDimensions,
  formatBytesShort,
  RECEIPT_MAX_DIMENSION,
  RECEIPT_SKIP_COMPRESS_MAX_BYTES,
  shouldSkipCompression,
} from "../src/lib/image-compress.js";

describe("client receipt image pre-compression helpers", () => {
  it("scales portrait and landscape oversized images proportionally to maxDimension", () => {
    expect(computeTargetDimensions(4096, 3072, 2048)).toEqual({
      width: 2048,
      height: 1536,
      resized: true,
    });
    expect(computeTargetDimensions(1800, 3600, 2048)).toEqual({
      width: 1024,
      height: 2048,
      resized: true,
    });
  });

  it("does not upscale images already within maxDimension", () => {
    expect(computeTargetDimensions(1200, 1600, 2048)).toEqual({
      width: 1200,
      height: 1600,
      resized: false,
    });
  });

  it("skips re-encoding only when both size and dimensions are within safe thresholds", () => {
    expect(
      shouldSkipCompression({
        sizeBytes: RECEIPT_SKIP_COMPRESS_MAX_BYTES - 1024,
        width: 1200,
        height: 1800,
      }),
    ).toBe(true);

    expect(
      shouldSkipCompression({
        sizeBytes: RECEIPT_SKIP_COMPRESS_MAX_BYTES + 1,
        width: 1200,
        height: 1800,
      }),
    ).toBe(false);

    expect(
      shouldSkipCompression({
        sizeBytes: 200 * 1024,
        width: RECEIPT_MAX_DIMENSION + 100,
        height: 1200,
      }),
    ).toBe(false);
  });

  it("falls back transparently to the original file when browser canvas APIs are unavailable", async () => {
    const raw = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "receipt.jpg", {
      type: "image/jpeg",
    });
    const res = await compressReceiptImage(raw);
    expect(res.file).toBe(raw);
    expect(res.compressed).toBe(false);
    expect(res.originalBytes).toBe(4);
    expect(res.finalBytes).toBe(4);
    expect(res.fallbackReason).toBe("unsupported_environment");
  });

  it("formats byte sizes cleanly", () => {
    expect(formatBytesShort(512)).toBe("512 B");
    expect(formatBytesShort(380 * 1024)).toBe("380 KB");
    expect(formatBytesShort(4.25 * 1024 * 1024)).toBe("4.25 MB");
  });
});
