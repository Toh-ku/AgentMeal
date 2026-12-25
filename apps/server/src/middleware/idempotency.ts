import crypto from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { UserAccount } from "@agent-meal/protocol";
import { AppError, type IdempotencyStore } from "@agent-meal/core";

const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60; // 24h
const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

export function createIdempotencyMiddleware(
  store: IdempotencyStore,
  options: { ttlSeconds?: number } = {},
): MiddlewareHandler<{ Variables: { user: UserAccount } }> {
  const ttlSeconds = Math.max(
    60,
    options.ttlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS,
  );

  return async (c, next) => {
    const rawKey = c.req.header("idempotency-key")?.trim();
    if (!rawKey) {
      await next();
      return;
    }

    if (!IDEMPOTENCY_KEY_RE.test(rawKey)) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Idempotency-Key 格式无效（仅允许 1–128 位字母、数字或 . _ : -）。",
        statusCode: 400,
        retryable: false,
      });
    }

    const user = c.get("user");
    const userScope = user?.id ?? "anonymous";
    const method = c.req.method.toUpperCase();
    const reqPath = c.req.path;
    const rawBody = await c.req.text();

    const requestHash = crypto
      .createHash("sha256")
      .update(`${userScope}:${method}:${reqPath}:${rawBody}`, "utf8")
      .digest("hex");
    const scopeKey = `${userScope}:${method}:${reqPath}:${rawKey}`;

    const beginRes = await store.begin(scopeKey, requestHash, ttlSeconds);
    if (beginRes.status === "in_flight") {
      throw new AppError({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键的请求正在处理中，请稍后重试。",
        statusCode: 409,
        retryable: true,
      });
    }
    if (beginRes.status === "conflict") {
      throw new AppError({
        code: "IDEMPOTENCY_CONFLICT",
        message: "Idempotency-Key 已被用于不同的请求内容。",
        statusCode: 409,
        retryable: false,
      });
    }
    if (beginRes.status === "completed") {
      c.res = c.newResponse(
        beginRes.bodyJson,
        beginRes.statusCode as 200,
        {
          "Content-Type": "application/json; charset=utf-8",
          "X-Idempotency-Replayed": "true",
        },
      );
      return;
    }

    try {
      await next();
    } catch (err) {
      await store.abort(scopeKey).catch(() => {});
      throw err;
    }

    const status = c.res?.status ?? 500;
    if (c.error || status < 200 || status >= 300) {
      await store.abort(scopeKey).catch(() => {});
      return;
    }

    const bodyJson = await c.res.clone().text();
    await store.complete(
      scopeKey,
      requestHash,
      status,
      bodyJson,
      ttlSeconds,
    );
  };
}
