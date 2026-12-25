import { describe, expect, it } from "vitest";
import {
  detectImageMimeFromMagicBytes,
  parseImageDimensions,
} from "../src/intake/pipeline/image-header.js";
import {
  cleanDisplayIngredientName,
  normalizeIngredientName,
} from "../src/inventory/ingredient-normalizer.js";

function buildPngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  buf[8] = 0x00;
  buf[9] = 0x00;
  buf[10] = 0x00;
  buf[11] = 0x0d;
  // "IHDR"
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  // Width (uint32 BE)
  buf[16] = (width >>> 24) & 0xff;
  buf[17] = (width >>> 16) & 0xff;
  buf[18] = (width >>> 8) & 0xff;
  buf[19] = width & 0xff;
  // Height (uint32 BE)
  buf[20] = (height >>> 24) & 0xff;
  buf[21] = (height >>> 16) & 0xff;
  buf[22] = (height >>> 8) & 0xff;
  buf[23] = height & 0xff;
  return buf;
}

function buildJpegWithSegments(params: {
  sofMarker: number;
  width: number;
  height: number;
  includeApp0?: boolean;
  includeExifApp1?: boolean;
  includeFillBytes?: boolean;
}): Uint8Array {
  const chunks: number[] = [0xff, 0xd8]; // SOI

  if (params.includeApp0) {
    // APP0 JFIF segment: length = 16 (2 len + 14 payload)
    chunks.push(
      0xff,
      0xe0,
      0x00,
      0x10,
      0x4a,
      0x46,
      0x49,
      0x46,
      0x00,
      0x01,
      0x01,
      0x00,
      0x00,
      0x01,
      0x00,
      0x01,
      0x00,
      0x00,
    );
  }

  if (params.includeExifApp1) {
    // APP1 EXIF segment: length = 12 (2 len + 10 payload)
    chunks.push(
      0xff,
      0xe1,
      0x00,
      0x0c,
      0x45,
      0x78,
      0x69,
      0x66,
      0x00,
      0x00,
      0x4d,
      0x4d,
      0x00,
      0x2a,
    );
  }

  // Optional standalone restart marker + fill bytes
  if (params.includeFillBytes) {
    chunks.push(0xff, 0xd0, 0xff, 0xff);
  }

  // SOF segment: length = 11 (2 len + 1 precision + 2 height + 2 width + 1 components + 3 comp info)
  chunks.push(
    0xff,
    params.sofMarker,
    0x00,
    0x0b,
    0x08, // 8-bit precision
    (params.height >>> 8) & 0xff,
    params.height & 0xff,
    (params.width >>> 8) & 0xff,
    params.width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
  );

  // SOS + EOI
  chunks.push(0xff, 0xda, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9);
  return new Uint8Array(chunks);
}

function buildWebpVp8(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  // RIFF....WEBP
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf[4] = 22;
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  // "VP8 "
  buf.set([0x56, 0x50, 0x38, 0x20], 12);
  buf[16] = 10; // chunk size
  // Frame tag (keyframe: bit 0 = 0)
  buf[20] = 0x10;
  buf[21] = 0x00;
  buf[22] = 0x00;
  // VP8 start code
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  // 14-bit width + 2-bit scale (LE)
  buf[26] = width & 0xff;
  buf[27] = (width >>> 8) & 0x3f;
  // 14-bit height + 2-bit scale (LE)
  buf[28] = height & 0xff;
  buf[29] = (height >>> 8) & 0x3f;
  return buf;
}

function buildWebpVp8l(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(25);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf[4] = 17;
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  // "VP8L"
  buf.set([0x56, 0x50, 0x38, 0x4c], 12);
  buf[16] = 5; // chunk size
  // Signature byte
  buf[20] = 0x2f;
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
  buf[21] = bits & 0xff;
  buf[22] = (bits >>> 8) & 0xff;
  buf[23] = (bits >>> 16) & 0xff;
  buf[24] = (bits >>> 24) & 0xff;
  return buf;
}

function buildWebpVp8x(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf[4] = 22;
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  // "VP8X"
  buf.set([0x56, 0x50, 0x38, 0x58], 12);
  buf[16] = 10; // chunk size
  // Flags (4 bytes) at 20..23
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >>> 8) & 0xff;
  buf[26] = (wMinus1 >>> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >>> 8) & 0xff;
  buf[29] = (hMinus1 >>> 16) & 0xff;
  return buf;
}

describe("image-header MIME detection and dimension parsing", () => {
  it("parses valid PNG dimensions and detects image/png", () => {
    const png = buildPngHeader(1280, 720);
    expect(detectImageMimeFromMagicBytes(png)).toBe("image/png");
    expect(parseImageDimensions(png)).toEqual({
      width: 1280,
      height: 720,
      mimeType: "image/png",
    });

    const tinyPng = buildPngHeader(1, 1);
    expect(parseImageDimensions(tinyPng)).toEqual({
      width: 1,
      height: 1,
      mimeType: "image/png",
    });
  });

  it("parses valid JPEG SOF0 and SOF2 with APP0/EXIF segments and fill bytes ahead", () => {
    const baselineJpeg = buildJpegWithSegments({
      sofMarker: 0xc0, // SOF0
      width: 1080,
      height: 1920,
      includeApp0: true,
      includeExifApp1: true,
    });
    expect(detectImageMimeFromMagicBytes(baselineJpeg)).toBe("image/jpeg");
    expect(parseImageDimensions(baselineJpeg)).toEqual({
      width: 1080,
      height: 1920,
      mimeType: "image/jpeg",
    });

    const progressiveJpeg = buildJpegWithSegments({
      sofMarker: 0xc2, // SOF2
      width: 640,
      height: 480,
      includeApp0: true,
      includeExifApp1: true,
      includeFillBytes: true,
    });
    expect(parseImageDimensions(progressiveJpeg)).toEqual({
      width: 640,
      height: 480,
      mimeType: "image/jpeg",
    });
  });

  it("parses valid WebP VP8 (lossy), VP8L (lossless), and VP8X (extended)", () => {
    const vp8 = buildWebpVp8(800, 600);
    expect(detectImageMimeFromMagicBytes(vp8)).toBe("image/webp");
    expect(parseImageDimensions(vp8)).toEqual({
      width: 800,
      height: 600,
      mimeType: "image/webp",
    });

    const vp8l = buildWebpVp8l(1024, 768);
    expect(detectImageMimeFromMagicBytes(vp8l)).toBe("image/webp");
    expect(parseImageDimensions(vp8l)).toEqual({
      width: 1024,
      height: 768,
      mimeType: "image/webp",
    });

    const vp8x = buildWebpVp8x(2400, 3600);
    expect(detectImageMimeFromMagicBytes(vp8x)).toBe("image/webp");
    expect(parseImageDimensions(vp8x)).toEqual({
      width: 2400,
      height: 3600,
      mimeType: "image/webp",
    });
  });

  it("returns null for minimal 12-byte/16-byte fixtures without SOF/IHDR/VP8 payload", () => {
    // Minimal 12-byte JFIF fixture (SOI + APP0 header only, no SOF)
    const minimalJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    expect(detectImageMimeFromMagicBytes(minimalJpeg)).toBe("image/jpeg");
    expect(parseImageDimensions(minimalJpeg)).toBeNull();

    // Minimal 16-byte PNG signature + partial header
    const minimalPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    expect(detectImageMimeFromMagicBytes(minimalPng)).toBe("image/png");
    expect(parseImageDimensions(minimalPng)).toBeNull();

    // Minimal 12-byte RIFF/WEBP header without VP8 chunk
    const minimalWebp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50,
    ]);
    expect(detectImageMimeFromMagicBytes(minimalWebp)).toBe("image/webp");
    expect(parseImageDimensions(minimalWebp)).toBeNull();
  });

  it("never throws on empty, unsupported, truncated, or corrupted bytes", () => {
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0x00, 0x01, 0x02]),
      new TextEncoder().encode("not an image at all"),
      // PNG with invalid chunk name instead of IHDR
      new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x58, 0x58, 0x58, 0x58,
        0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00,
      ]),
      // PNG with zero dimensions
      buildPngHeader(0, 100),
      // JPEG with zero segment length (must not infinite-loop)
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xd9]),
      // JPEG stopping at SOS before any SOF
      new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9]),
      // JPEG with truncated SOF0
      new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01]),
      // JPEG with garbage non-FF marker byte
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0x12, 0x34]),
      // WebP VP8 with bad start code
      (() => {
        const bad = buildWebpVp8(320, 240);
        bad[23] = 0x00;
        return bad;
      })(),
      // WebP VP8L with bad signature byte
      (() => {
        const bad = buildWebpVp8l(320, 240);
        bad[20] = 0x00;
        return bad;
      })(),
      // WebP VP8X truncated
      buildWebpVp8x(320, 240).subarray(0, 26),
    ];

    for (const sample of cases) {
      expect(() => detectImageMimeFromMagicBytes(sample)).not.toThrow();
      expect(() => parseImageDimensions(sample)).not.toThrow();
      expect(parseImageDimensions(sample)).toBeNull();
    }
  });
});

describe("cleanDisplayIngredientName", () => {
  it("strips promo brackets, store prefixes, and weight/spec suffixes", () => {
    expect(cleanDisplayIngredientName("【限时特惠】鲜牛奶 950ml*2")).toBe("鲜牛奶");
    expect(cleanDisplayIngredientName("[特价] 盒马嫩豆腐 350g/盒")).toBe("嫩豆腐");
    expect(cleanDisplayIngredientName("山姆五花肉 约500g")).toBe("五花肉");
    expect(cleanDisplayIngredientName("【会员专享】基围虾 300g/袋")).toBe("基围虾");
    expect(cleanDisplayIngredientName("鲜香菇 /袋")).toBe("鲜香菇");
    expect(cleanDisplayIngredientName("【限时特惠】山姆有机散装西红柿 500g")).toBe(
      "有机散装西红柿",
    );
    expect(normalizeIngredientName("【限时特惠】山姆有机散装西红柿 500g")).toBe(
      "番茄",
    );
  });

  it("keeps standard Chinese food names intact", () => {
    const keepIntact = [
      "冷冻水饺",
      "嫩豆腐",
      "鲜香菇",
      "五花肉",
      "基围虾",
      "鲜牛奶",
      "挂面",
    ];
    for (const name of keepIntact) {
      expect(cleanDisplayIngredientName(name)).toBe(name);
    }
  });
});
