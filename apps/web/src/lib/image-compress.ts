export const RECEIPT_MAX_DIMENSION = 2048;
export const RECEIPT_JPEG_QUALITY = 0.85;
export const RECEIPT_SKIP_COMPRESS_MAX_BYTES = 600 * 1024;

export interface ImageDimensions {
  width: number;
  height: number;
  resized: boolean;
}

export interface CompressReceiptOptions {
  maxDimension?: number;
  quality?: number;
  skipUnderBytes?: number;
}

export interface CompressedReceiptImage {
  file: File;
  originalBytes: number;
  finalBytes: number;
  compressed: boolean;
  width?: number;
  height?: number;
  fallbackReason?: string;
}

export function computeTargetDimensions(
  width: number,
  height: number,
  maxDimension = RECEIPT_MAX_DIMENSION,
): ImageDimensions {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    maxDimension <= 0
  ) {
    return { width, height, resized: false };
  }

  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { width: Math.round(width), height: Math.round(height), resized: false };
  }

  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

export function shouldSkipCompression(params: {
  sizeBytes: number;
  width: number;
  height: number;
  maxDimension?: number;
  skipUnderBytes?: number;
}): boolean {
  const maxDim = params.maxDimension ?? RECEIPT_MAX_DIMENSION;
  const skipBytes = params.skipUnderBytes ?? RECEIPT_SKIP_COMPRESS_MAX_BYTES;
  return (
    params.sizeBytes <= skipBytes &&
    Math.max(params.width, params.height) <= maxDim
  );
}

export function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function replaceExtWithJpg(filename: string): string {
  const base = filename.replace(/\.[^/.]+$/, "");
  return `${base || "receipt"}.jpg`;
}

export async function compressReceiptImage(
  file: File,
  options: CompressReceiptOptions = {},
): Promise<CompressedReceiptImage> {
  const maxDimension = options.maxDimension ?? RECEIPT_MAX_DIMENSION;
  const quality = options.quality ?? RECEIPT_JPEG_QUALITY;
  const skipUnderBytes =
    options.skipUnderBytes ?? RECEIPT_SKIP_COMPRESS_MAX_BYTES;

  if (
    typeof createImageBitmap !== "function" ||
    typeof document === "undefined"
  ) {
    return {
      file,
      originalBytes: file.size,
      finalBytes: file.size,
      compressed: false,
      fallbackReason: "unsupported_environment",
    };
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file, {
      imageOrientation: "from-image",
    });
  } catch {
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      return {
        file,
        originalBytes: file.size,
        finalBytes: file.size,
        compressed: false,
        fallbackReason: "decode_failed",
      };
    }
  }

  try {
    const { width: srcW, height: srcH } = bitmap;
    if (
      shouldSkipCompression({
        sizeBytes: file.size,
        width: srcW,
        height: srcH,
        maxDimension,
        skipUnderBytes,
      })
    ) {
      return {
        file,
        originalBytes: file.size,
        finalBytes: file.size,
        compressed: false,
        width: srcW,
        height: srcH,
      };
    }

    const target = computeTargetDimensions(srcW, srcH, maxDimension);
    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return {
        file,
        originalBytes: file.size,
        finalBytes: file.size,
        compressed: false,
        width: srcW,
        height: srcH,
        fallbackReason: "canvas_context_unavailable",
      };
    }

    // Fill white background so transparent PNG/WebP screenshots never turn black in JPEG
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, target.width, target.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, target.width, target.height);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), "image/jpeg", quality);
    });

    if (!blob || blob.size === 0 || blob.size >= file.size) {
      return {
        file,
        originalBytes: file.size,
        finalBytes: file.size,
        compressed: false,
        width: srcW,
        height: srcH,
        fallbackReason:
          blob && blob.size >= file.size ? "larger_than_original" : "encode_failed",
      };
    }

    const compressedFile = new File([blob], replaceExtWithJpg(file.name), {
      type: "image/jpeg",
      lastModified: file.lastModified || Date.now(),
    });

    return {
      file: compressedFile,
      originalBytes: file.size,
      finalBytes: compressedFile.size,
      compressed: true,
      width: target.width,
      height: target.height,
    };
  } catch {
    return {
      file,
      originalBytes: file.size,
      finalBytes: file.size,
      compressed: false,
      fallbackReason: "compress_error",
    };
  } finally {
    bitmap?.close();
  }
}
