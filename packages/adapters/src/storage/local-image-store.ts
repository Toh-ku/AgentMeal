import fs from "node:fs/promises";
import path from "node:path";
import {
  AppError,
  type ImageStore,
  type SavedImageInfo,
  type StoredImageFileEntry,
} from "@agent-meal/core";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MONTH_DIR_PATTERN = /^\d{4}-\d{2}$/;

export function detectImageMimeFromMagicBytes(
  bytes: Uint8Array,
): { mimeType: "image/jpeg" | "image/png" | "image/webp"; ext: string } | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: "png" };
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp", ext: "webp" };
  }
  return null;
}

export class LocalImageStore implements ImageStore {
  private readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = path.resolve(dataDir, "receipts");
  }

  async saveImage(input: {
    id: string;
    bytes: Uint8Array;
    declaredMimeType?: string;
    createdAt: Date;
  }): Promise<SavedImageInfo> {
    if (!SAFE_ID_PATTERN.test(input.id)) {
      throw new AppError({
        code: "PATH_TRAVERSAL_BLOCKED",
        message: "非法的凭证标识格式。",
        statusCode: 400,
      });
    }

    if (input.bytes.byteLength === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "上传的图片文件为空。",
        statusCode: 400,
      });
    }

    if (input.bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new AppError({
        code: "PAYLOAD_TOO_LARGE",
        message: "上传图片超过 10MB 限制。",
        statusCode: 413,
      });
    }

    const detected = detectImageMimeFromMagicBytes(input.bytes);
    if (!detected) {
      throw new AppError({
        code: "UNSUPPORTED_MEDIA_TYPE",
        message: "仅支持 JPEG、PNG 或 WebP 格式的图片文件。",
        statusCode: 415,
      });
    }

    const year = input.createdAt.getUTCFullYear();
    const month = String(input.createdAt.getUTCMonth() + 1).padStart(2, "0");
    const relPath = `${year}-${month}/${input.id}.${detected.ext}`;
    const fullPath = this.resolveSafePath(relPath);

    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, input.bytes);

    return {
      relativePath: relPath,
      mimeType: detected.mimeType,
      sizeBytes: input.bytes.byteLength,
    };
  }

  async purgeImage(relativePath: string): Promise<void> {
    const fullPath = this.resolveSafePath(relativePath);
    await fs.rm(fullPath, { force: true });
  }

  async listStoredImages(): Promise<StoredImageFileEntry[]> {
    let entries;
    try {
      entries = await fs.readdir(this.rootDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const out: StoredImageFileEntry[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !MONTH_DIR_PATTERN.test(entry.name)) {
        continue;
      }
      const monthPath = path.join(this.rootDir, entry.name);
      let files;
      try {
        files = await fs.readdir(monthPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile()) continue;
        const fullFile = path.join(monthPath, file.name);
        try {
          const stat = await fs.stat(fullFile);
          out.push({
            relativePath: `${entry.name}/${file.name}`,
            mtimeMs: stat.mtimeMs,
            sizeBytes: stat.size,
          });
        } catch {
          // Ignore races where file disappeared mid-scan
        }
      }
    }
    return out;
  }

  async removeEmptyMonthDirs(): Promise<number> {
    let entries;
    try {
      entries = await fs.readdir(this.rootDir, { withFileTypes: true });
    } catch {
      return 0;
    }

    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !MONTH_DIR_PATTERN.test(entry.name)) {
        continue;
      }
      const monthPath = path.join(this.rootDir, entry.name);
      try {
        const remaining = await fs.readdir(monthPath);
        if (remaining.length === 0) {
          await fs.rmdir(monthPath);
          removed += 1;
        }
      } catch {
        // Non-empty or already removed
      }
    }
    return removed;
  }

  resolveSafePath(relativePath: string): string {
    const normalized = path.normalize(relativePath);
    const resolved = path.resolve(this.rootDir, normalized);
    const rootWithSep = this.rootDir.endsWith(path.sep)
      ? this.rootDir
      : `${this.rootDir}${path.sep}`;

    if (resolved !== this.rootDir && !resolved.startsWith(rootWithSep)) {
      throw new AppError({
        code: "PATH_TRAVERSAL_BLOCKED",
        message: "拒绝访问越界文件路径。",
        statusCode: 400,
      });
    }
    return resolved;
  }
}
