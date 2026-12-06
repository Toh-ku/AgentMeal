import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppError } from "@agent-meal/core";
import { SAMPLE_JPEG_BYTES, SAMPLE_PNG_BYTES } from "@agent-meal/fakes";
import { LocalImageStore } from "../src/storage/local-image-store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-img-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalImageStore", () => {
  it("saves valid PNG and JPEG files by magic bytes and purges them", async () => {
    const dir = makeTempDir();
    const store = new LocalImageStore(dir);
    const saved = await store.saveImage({
      id: "img_0001",
      bytes: SAMPLE_PNG_BYTES,
      createdAt: new Date("2026-12-06T00:00:00.000Z"),
    });

    expect(saved.mimeType).toBe("image/png");
    expect(saved.relativePath).toBe("2026-12/img_0001.png");
    const full = store.resolveSafePath(saved.relativePath);
    expect(fs.existsSync(full)).toBe(true);

    await store.purgeImage(saved.relativePath);
    expect(fs.existsSync(full)).toBe(false);

    const jpg = await store.saveImage({
      id: "img_0002",
      bytes: SAMPLE_JPEG_BYTES,
      createdAt: new Date("2026-12-06T00:00:00.000Z"),
    });
    expect(jpg.mimeType).toBe("image/jpeg");
  });

  it("rejects non-image payloads even if declared as image/jpeg", async () => {
    const store = new LocalImageStore(makeTempDir());
    await expect(
      store.saveImage({
        id: "img_bad",
        bytes: new TextEncoder().encode("not an image"),
        declaredMimeType: "image/jpeg",
        createdAt: new Date("2026-12-06T00:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE", statusCode: 415 });
  });

  it("rejects payloads larger than 10MB", async () => {
    const store = new LocalImageStore(makeTempDir());
    const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
    oversized.set(SAMPLE_JPEG_BYTES, 0);

    await expect(
      store.saveImage({
        id: "img_big",
        bytes: oversized,
        createdAt: new Date("2026-12-06T00:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", statusCode: 413 });
  });

  it("blocks directory traversal attempts", async () => {
    const store = new LocalImageStore(makeTempDir());
    await expect(store.purgeImage("../secrets.json")).rejects.toBeInstanceOf(
      AppError,
    );
    await expect(store.purgeImage("../secrets.json")).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_BLOCKED",
    });
  });
});
