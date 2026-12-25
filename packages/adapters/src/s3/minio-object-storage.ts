import { Readable } from "node:stream";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  AppError,
  detectImageMimeFromMagicBytes,
  type ObjectStorage,
} from "@agent-meal/core";

export const DEFAULT_MAX_OBJECT_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface MinioObjectStorageOptions {
  endpoint?: string;
  publicEndpoint?: string;
  region?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  defaultMaxBytes?: number;
}

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    record.$metadata?.httpStatusCode === 404 ||
    record.name === "NotFound" ||
    record.name === "NoSuchKey" ||
    record.name === "NoSuchBucket" ||
    record.Code === "NoSuchKey" ||
    record.Code === "NotFound"
  );
}

function toWebReadableStream(body: unknown): ReadableStream<Uint8Array> {
  if (!body || typeof body !== "object") {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "对象存储返回了空响应体。",
      statusCode: 500,
      retryable: true,
    });
  }
  const maybeWeb = body as {
    transformToWebStream?: () => ReadableStream<Uint8Array>;
    getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
  };
  if (typeof maybeWeb.transformToWebStream === "function") {
    return maybeWeb.transformToWebStream();
  }
  if (typeof maybeWeb.getReader === "function") {
    return body as ReadableStream<Uint8Array>;
  }
  if (body instanceof Readable) {
    return Readable.toWeb(body) as ReadableStream<Uint8Array>;
  }
  throw new AppError({
    code: "INTERNAL_ERROR",
    message: "不支持的对象存储响应流类型。",
    statusCode: 500,
    retryable: false,
  });
}

function assertSafeObjectKey(objectKey: string): void {
  if (
    !objectKey ||
    objectKey.startsWith("/") ||
    objectKey.includes("\\") ||
    objectKey.split("/").some((seg) => seg === "..")
  ) {
    throw new AppError({
      code: "PATH_TRAVERSAL_BLOCKED",
      message: "非法的对象存储键名（objectKey）。",
      statusCode: 400,
      retryable: false,
    });
  }
}

export class MinioObjectStorage implements ObjectStorage {
  readonly bucket: string;
  readonly endpoint: string;
  readonly publicEndpoint: string;
  readonly region: string;
  readonly defaultMaxBytes: number;

  private readonly publicBasePath: string;
  private readonly internalClient: S3Client;
  private readonly signerClient: S3Client;

  constructor(options: MinioObjectStorageOptions = {}) {
    const endpoint = (options.endpoint ?? process.env.S3_ENDPOINT ?? "").trim();
    const publicEndpoint = (
      options.publicEndpoint ??
      process.env.S3_PUBLIC_ENDPOINT ??
      endpoint
    ).trim();
    const region = (
      options.region ??
      process.env.S3_REGION ??
      "us-east-1"
    ).trim();
    const bucket = (
      options.bucket ??
      process.env.S3_BUCKET ??
      "agentmeal-receipts"
    ).trim();
    const accessKeyId = (
      options.accessKeyId ??
      process.env.S3_ACCESS_KEY ??
      ""
    ).trim();
    const secretAccessKey = (
      options.secretAccessKey ??
      process.env.S3_SECRET_KEY ??
      ""
    ).trim();

    if (!endpoint || !publicEndpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message:
          "MinioObjectStorage 缺少必需配置（endpoint, publicEndpoint, bucket, accessKeyId, secretAccessKey）。",
        statusCode: 500,
        retryable: false,
      });
    }

    let parsedPublic: URL;
    try {
      new URL(endpoint);
      parsedPublic = new URL(publicEndpoint);
    } catch {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "MinioObjectStorage 的 endpoint 或 publicEndpoint 不是合法 URL。",
        statusCode: 500,
        retryable: false,
      });
    }

    this.endpoint = endpoint;
    this.publicEndpoint = publicEndpoint;
    this.region = region;
    this.bucket = bucket;
    this.defaultMaxBytes = options.defaultMaxBytes ?? DEFAULT_MAX_OBJECT_BYTES;
    this.publicBasePath = parsedPublic.pathname.replace(/\/+$/, "");

    const credentials = { accessKeyId, secretAccessKey };

    this.internalClient = new S3Client({
      region: this.region,
      endpoint: this.endpoint,
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials,
    });

    // Sign with origin-only URL so SigV4 signs CanonicalURI = "/<bucket>/<key>"
    // and Host = parsedPublic.host, matching Nginx strip-prefix proxy forwarding.
    this.signerClient = new S3Client({
      region: this.region,
      endpoint: parsedPublic.origin,
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials,
    });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.internalClient.send(
        new HeadBucketCommand({ Bucket: this.bucket }),
      );
    } catch (err) {
      if (!isS3NotFoundError(err)) {
        throw err;
      }
      await this.internalClient.send(
        new CreateBucketCommand({ Bucket: this.bucket }),
      );
    }
  }

  async checkHealth(): Promise<boolean> {
    try {
      await this.internalClient.send(
        new HeadBucketCommand({ Bucket: this.bucket }),
      );
      return true;
    } catch {
      return false;
    }
  }

  async createPresignedUploadUrl(input: {
    objectKey: string;
    contentType: "image/jpeg" | "image/png" | "image/webp";
    maxBytes: number;
    expiresInSeconds: number;
  }): Promise<{
    uploadUrl: string;
    headers: Record<string, string>;
    expiresAt: string;
  }> {
    assertSafeObjectKey(input.objectKey);
    if (!Number.isFinite(input.maxBytes) || input.maxBytes <= 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "maxBytes 必须为正整数。",
        statusCode: 400,
        retryable: false,
      });
    }
    if (!Number.isFinite(input.expiresInSeconds) || input.expiresInSeconds <= 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "expiresInSeconds 必须为正整数。",
        statusCode: 400,
        retryable: false,
      });
    }

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: input.objectKey,
      ContentType: input.contentType,
      ContentLength: input.maxBytes,
    });

    const rawSignedUrl = await getSignedUrl(this.signerClient, command, {
      expiresIn: input.expiresInSeconds,
    });

    const signedUrl = new URL(rawSignedUrl);
    if (this.publicBasePath) {
      signedUrl.pathname = `${this.publicBasePath}${signedUrl.pathname}`;
    }

    return {
      uploadUrl: signedUrl.toString(),
      // Never return Content-Length in headers; browsers forbid manual Content-Length
      // and populate it automatically from the PUT body matching signed ContentLength.
      headers: {
        "Content-Type": input.contentType,
      },
      expiresAt: new Date(
        Date.now() + input.expiresInSeconds * 1000,
      ).toISOString(),
    };
  }

  async headObject(objectKey: string): Promise<{
    exists: boolean;
    sizeBytes: number;
    contentType?: string;
  }> {
    assertSafeObjectKey(objectKey);
    try {
      const res = await this.internalClient.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
      );
      return {
        exists: true,
        sizeBytes: Number(res.ContentLength ?? 0),
        contentType: res.ContentType,
      };
    } catch (err) {
      if (isS3NotFoundError(err)) {
        return { exists: false, sizeBytes: 0 };
      }
      throw err;
    }
  }

  async getObjectStream(objectKey: string): Promise<ReadableStream<Uint8Array>> {
    assertSafeObjectKey(objectKey);
    try {
      const res = await this.internalClient.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
      );
      return toWebReadableStream(res.Body);
    } catch (err) {
      if (isS3NotFoundError(err)) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `对象不存在: ${objectKey}`,
          statusCode: 404,
          retryable: false,
        });
      }
      throw err;
    }
  }

  async getObjectBytes(
    objectKey: string,
    maxBytes: number = this.defaultMaxBytes,
  ): Promise<Uint8Array> {
    assertSafeObjectKey(objectKey);
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "maxBytes 必须为正整数。",
        statusCode: 400,
        retryable: false,
      });
    }

    let res;
    try {
      res = await this.internalClient.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
      );
    } catch (err) {
      if (isS3NotFoundError(err)) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `对象不存在: ${objectKey}`,
          statusCode: 404,
          retryable: false,
        });
      }
      throw err;
    }

    const stream = toWebReadableStream(res.Body);
    if (
      typeof res.ContentLength === "number" &&
      res.ContentLength > maxBytes
    ) {
      await stream.cancel().catch(() => {});
      throw new AppError({
        code: "PAYLOAD_TOO_LARGE",
        message: `对象大小 (${res.ContentLength} 字节) 超过上限 (${maxBytes} 字节)。`,
        statusCode: 413,
        retryable: false,
      });
    }

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AppError({
            code: "PAYLOAD_TOO_LARGE",
            message: `对象读取字节数超过上限 (${maxBytes} 字节)。`,
            statusCode: 413,
            retryable: false,
          });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const detectedMime = detectImageMimeFromMagicBytes(merged);
    if (!detectedMime) {
      throw new AppError({
        code: "UNSUPPORTED_MEDIA_TYPE",
        message: "文件内容不是受支持的图片格式（仅支持 JPEG/PNG/WebP 魔数校验）。",
        statusCode: 415,
        retryable: false,
      });
    }

    return merged;
  }

  async deleteObject(objectKey: string): Promise<void> {
    assertSafeObjectKey(objectKey);
    await this.internalClient.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      }),
    );
  }

  async listObjects(prefix: string): Promise<
    Array<{
      objectKey: string;
      sizeBytes: number;
      lastModifiedAt: Date;
    }>
  > {
    const items: Array<{
      objectKey: string;
      sizeBytes: number;
      lastModifiedAt: Date;
    }> = [];
    let continuationToken: string | undefined;

    do {
      const res = await this.internalClient.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const entry of res.Contents ?? []) {
        if (!entry.Key) continue;
        items.push({
          objectKey: entry.Key,
          sizeBytes: Number(entry.Size ?? 0),
          lastModifiedAt: entry.LastModified ?? new Date(0),
        });
      }

      continuationToken = res.IsTruncated
        ? res.NextContinuationToken
        : undefined;
    } while (continuationToken);

    return items;
  }
}
