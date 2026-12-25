export type SupportedImageMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface ImageDimensions {
  width: number;
  height: number;
  mimeType: SupportedImageMimeType;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function matchesAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset + ascii.length > bytes.byteLength) {
    return false;
  }
  for (let i = 0; i < ascii.length; i += 1) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

/**
 * Detects JPEG, PNG, or WebP MIME type strictly from binary magic bytes.
 * Returns null if unrecognized or truncated. Never throws.
 */
export function detectImageMimeFromMagicBytes(
  bytes: Uint8Array,
): SupportedImageMimeType | null {
  if (!(bytes instanceof Uint8Array)) {
    return null;
  }

  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (bytes.byteLength >= PNG_SIGNATURE.length) {
    let isPng = true;
    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
      if (bytes[i] !== PNG_SIGNATURE[i]) {
        isPng = false;
        break;
      }
    }
    if (isPng) {
      return "image/png";
    }
  }

  if (
    bytes.byteLength >= 12 &&
    matchesAscii(bytes, 0, "RIFF") &&
    matchesAscii(bytes, 8, "WEBP")
  ) {
    return "image/webp";
  }

  return null;
}

function parsePngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength < 24) {
    return null;
  }
  if (!matchesAscii(bytes, 12, "IHDR")) {
    return null;
  }
  const chunkLength = readUint32BE(bytes, 8);
  if (chunkLength < 13) {
    return null;
  }

  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) {
    return null;
  }

  return { width, height, mimeType: "image/png" };
}

function parseJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      return null;
    }

    // Consume one or more 0xFF marker prefix/fill bytes
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) {
      return null;
    }

    const marker = bytes[offset]!;
    offset += 1;

    // Standalone markers without length field (stuffed 0x00, TEM 0x01, RST0..RST7 0xD0..0xD7, SOI 0xD8)
    if (
      marker === 0x00 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd8)
    ) {
      continue;
    }

    // Stop at EOI (0xD9) or Start of Scan (0xDA)
    if (marker === 0xd9 || marker === 0xda) {
      return null;
    }

    // All remaining markers carry a 16-bit big-endian segment length (inclusive of the 2 length bytes)
    if (offset + 2 > bytes.byteLength) {
      return null;
    }
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2) {
      return null;
    }

    if (isJpegSofMarker(marker)) {
      // Relative to the 2-byte marker start (markerOffset = offset - 2):
      // +2..+3: segmentLength (offset), +4: precision (offset + 2),
      // +5..+6: height (offset + 3), +7..+8: width (offset + 5)
      if (segmentLength < 7 || offset + 7 > bytes.byteLength) {
        return null;
      }
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width === 0 || height === 0) {
        return null;
      }
      return { width, height, mimeType: "image/jpeg" };
    }

    offset += segmentLength;
  }

  return null;
}

function parseWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength < 20) {
    return null;
  }

  let offset = 12;
  let chunksScanned = 0;
  const maxChunks = 16;

  while (offset + 8 <= bytes.byteLength && chunksScanned < maxChunks) {
    chunksScanned += 1;
    const chunkSize = readUint32LE(bytes, offset + 4);
    const payloadOffset = offset + 8;

    if (matchesAscii(bytes, offset, "VP8 ")) {
      if (chunkSize < 10 || payloadOffset + 10 > bytes.byteLength) {
        return null;
      }
      // Bit 0 of frame tag must be 0 (keyframe), bytes 3..5 must be VP8 start code 9D 01 2A
      if (
        (bytes[payloadOffset]! & 0x01) !== 0 ||
        bytes[payloadOffset + 3] !== 0x9d ||
        bytes[payloadOffset + 4] !== 0x01 ||
        bytes[payloadOffset + 5] !== 0x2a
      ) {
        return null;
      }
      const rawWidth =
        bytes[payloadOffset + 6]! | (bytes[payloadOffset + 7]! << 8);
      const rawHeight =
        bytes[payloadOffset + 8]! | (bytes[payloadOffset + 9]! << 8);
      const width = rawWidth & 0x3fff;
      const height = rawHeight & 0x3fff;
      if (width === 0 || height === 0) {
        return null;
      }
      return { width, height, mimeType: "image/webp" };
    }

    if (matchesAscii(bytes, offset, "VP8L")) {
      if (chunkSize < 5 || payloadOffset + 5 > bytes.byteLength) {
        return null;
      }
      // Signature byte must be 0x2F
      if (bytes[payloadOffset] !== 0x2f) {
        return null;
      }
      const bits = readUint32LE(bytes, payloadOffset + 1);
      // Top 3 bits represent version_number and must be 0
      if (((bits >>> 29) & 0x07) !== 0) {
        return null;
      }
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return { width, height, mimeType: "image/webp" };
    }

    if (matchesAscii(bytes, offset, "VP8X")) {
      if (chunkSize < 10 || payloadOffset + 10 > bytes.byteLength) {
        return null;
      }
      const width =
        1 +
        (bytes[payloadOffset + 4]! |
          (bytes[payloadOffset + 5]! << 8) |
          (bytes[payloadOffset + 6]! << 16));
      const height =
        1 +
        (bytes[payloadOffset + 7]! |
          (bytes[payloadOffset + 8]! << 8) |
          (bytes[payloadOffset + 9]! << 16));
      if (width === 0 || height === 0) {
        return null;
      }
      return { width, height, mimeType: "image/webp" };
    }

    // Advance past unknown RIFF chunk (odd chunk sizes are padded with 1 byte)
    const paddedSize = chunkSize + (chunkSize & 1);
    const nextOffset = payloadOffset + paddedSize;
    if (nextOffset <= offset || nextOffset > bytes.byteLength) {
      return null;
    }
    offset = nextOffset;
  }

  return null;
}

/**
 * Pure TypeScript, zero-dependency parser for PNG, JPEG, and WebP header dimensions.
 * Returns null if bytes are unsupported, truncated, or malformed; never throws.
 */
export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const mimeType = detectImageMimeFromMagicBytes(bytes);
  if (!mimeType) {
    return null;
  }

  switch (mimeType) {
    case "image/png":
      return parsePngDimensions(bytes);
    case "image/jpeg":
      return parseJpegDimensions(bytes);
    case "image/webp":
      return parseWebpDimensions(bytes);
  }
}
