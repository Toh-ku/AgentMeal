import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "@agent-meal/core";
import { MinioObjectStorage } from "../../src/s3/index.js";
import {
  SAMPLE_JPEG_BYTES,
  SAMPLE_PNG_BYTES,
} from "../../../../tests/fixtures/receipt-fixtures.js";

const S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://localhost:9000";
const S3_PUBLIC_ENDPOINT =
  process.env.S3_PUBLIC_ENDPOINT ?? "http://localhost:8080/s3";
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY ?? "agentmeal";
const S3_SECRET_KEY = process.env.S3_SECRET_KEY ?? "agentmeal_minio_dev";
const S3_BUCKET = process.env.S3_BUCKET ?? "agentmeal-receipts";

describe("MinioObjectStorage integration (MinIO + Nginx /s3 proxy)", () => {
  const storage = new MinioObjectStorage({
    endpoint: S3_ENDPOINT,
    publicEndpoint: S3_PUBLIC_ENDPOINT,
    accessKeyId: S3_ACCESS_KEY,
    secretAccessKey: S3_SECRET_KEY,
    bucket: S3_BUCKET,
  });

  const runPrefix = `receipts/test-${crypto.randomUUID()}`;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    await storage.ensureBucket();
  }, 30_000);

  afterAll(async () => {
    await Promise.allSettled(
      createdKeys.map((key) => storage.deleteObject(key)),
    );
  }, 30_000);

  it("presigns PUT URL through Nginx /s3/, uploads without SignatureDoesNotMatch, heads, reads, lists, and deletes", async () => {
    const objectKey = `${runPrefix}/valid-receipt.jpg`;
    createdKeys.push(objectKey);

    const presigned = await storage.createPresignedUploadUrl({
      objectKey,
      contentType: "image/jpeg",
      maxBytes: SAMPLE_JPEG_BYTES.byteLength,
      expiresInSeconds: 300,
    });

    expect(presigned.uploadUrl.startsWith(`${S3_PUBLIC_ENDPOINT}/${S3_BUCKET}/${objectKey}`)).toBe(
      true,
    );
    expect(presigned.headers).toEqual({ "Content-Type": "image/jpeg" });
    expect(presigned.headers["Content-Length"]).toBeUndefined();

    const putRes = await fetch(presigned.uploadUrl, {
      method: "PUT",
      headers: presigned.headers,
      body: Buffer.from(SAMPLE_JPEG_BYTES),
    });
    expect(putRes.status).toBe(200);

    const head = await storage.headObject(objectKey);
    expect(head.exists).toBe(true);
    expect(head.sizeBytes).toBe(SAMPLE_JPEG_BYTES.byteLength);
    expect(head.contentType).toBe("image/jpeg");

    const bytes = await storage.getObjectBytes(objectKey);
    expect(Buffer.from(bytes).equals(Buffer.from(SAMPLE_JPEG_BYTES))).toBe(true);

    const stream = await storage.getObjectStream(objectKey);
    const streamed = Buffer.from(await new Response(stream).arrayBuffer());
    expect(streamed.equals(Buffer.from(SAMPLE_JPEG_BYTES))).toBe(true);

    const listed = await storage.listObjects(`${runPrefix}/`);
    expect(listed.some((item) => item.objectKey === objectKey)).toBe(true);

    await storage.deleteObject(objectKey);
    const headAfterDelete = await storage.headObject(objectKey);
    expect(headAfterDelete).toEqual({ exists: false, sizeBytes: 0 });
  }, 30_000);

  it("rejects spoofed .jpg file with non-image magic bytes (415 UNSUPPORTED_MEDIA_TYPE)", async () => {
    const spoofedKey = `${runPrefix}/spoofed.jpg`;
    createdKeys.push(spoofedKey);

    const fakePayload = Buffer.from("<html><script>alert(1)</script></html>");
    const presigned = await storage.createPresignedUploadUrl({
      objectKey: spoofedKey,
      contentType: "image/jpeg",
      maxBytes: fakePayload.byteLength,
      expiresInSeconds: 300,
    });

    const putRes = await fetch(presigned.uploadUrl, {
      method: "PUT",
      headers: presigned.headers,
      body: fakePayload,
    });
    expect(putRes.status).toBe(200);

    await expect(storage.getObjectBytes(spoofedKey)).rejects.toMatchObject({
      name: "AppError",
      code: "UNSUPPORTED_MEDIA_TYPE",
      statusCode: 415,
    });
  }, 30_000);

  it("rejects objects exceeding maxBytes limit (413 PAYLOAD_TOO_LARGE)", async () => {
    const oversizedKey = `${runPrefix}/large.png`;
    createdKeys.push(oversizedKey);

    const paddedPng = Buffer.concat([
      Buffer.from(SAMPLE_PNG_BYTES),
      Buffer.alloc(240, 0x00),
    ]);
    const presigned = await storage.createPresignedUploadUrl({
      objectKey: oversizedKey,
      contentType: "image/png",
      maxBytes: paddedPng.byteLength,
      expiresInSeconds: 300,
    });

    const putRes = await fetch(presigned.uploadUrl, {
      method: "PUT",
      headers: presigned.headers,
      body: paddedPng,
    });
    expect(putRes.status).toBe(200);

    let caught: unknown;
    try {
      await storage.getObjectBytes(oversizedKey, 64);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("PAYLOAD_TOO_LARGE");
    expect((caught as AppError).statusCode).toBe(413);
  }, 30_000);
});
