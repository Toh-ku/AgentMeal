import type { Redis } from "ioredis";
import {
  AppError,
  type IdempotencyBeginResult,
  type IdempotencyStore,
} from "@agent-meal/core";

const LUA_IDEMPOTENCY_BEGIN_SCRIPT = `
local key = KEYS[1]
local reqHash = ARGV[1]
local ttlSec = tonumber(ARGV[2])

local values = redis.call("HMGET", key, "state", "requestHash", "statusCode", "bodyJson")
local state = values[1]
local storedHash = values[2]

if not state then
  redis.call("HSET", key, "state", "processing", "requestHash", reqHash)
  redis.call("EXPIRE", key, ttlSec)
  return { "acquired" }
end

if storedHash ~= reqHash then
  return { "conflict" }
end

if state == "processing" then
  return { "in_flight" }
end

if state == "completed" then
  return { "completed", values[3], values[4] }
end

return { "conflict" }
`;

const LUA_IDEMPOTENCY_COMPLETE_SCRIPT = `
local key = KEYS[1]
local reqHash = ARGV[1]
local statusCode = ARGV[2]
local bodyJson = ARGV[3]
local ttlSec = tonumber(ARGV[4])

local storedHash = redis.call("HGET", key, "requestHash")
if storedHash and storedHash ~= reqHash then
  return 0
end

redis.call("HSET", key, "state", "completed", "requestHash", reqHash, "statusCode", statusCode, "bodyJson", bodyJson)
redis.call("EXPIRE", key, ttlSec)
return 1
`;

const LUA_IDEMPOTENCY_ABORT_SCRIPT = `
local state = redis.call("HGET", KEYS[1], "state")
if state == "processing" then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export interface RedisIdempotencyStoreOptions {
  keyPrefix?: string;
}

export class RedisIdempotencyStore implements IdempotencyStore {
  private readonly redis: Redis;
  private readonly keyPrefix: string;

  constructor(redis: Redis, options: RedisIdempotencyStoreOptions = {}) {
    this.redis = redis;
    this.keyPrefix = options.keyPrefix ?? "idempotency:";
  }

  private formatKey(scopeKey: string): string {
    return `${this.keyPrefix}${scopeKey}`;
  }

  async begin(
    scopeKey: string,
    requestHash: string,
    ttlSeconds: number,
  ): Promise<IdempotencyBeginResult> {
    if (!scopeKey || !requestHash) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "幂等键 scopeKey 与 requestHash 不能为空。",
        statusCode: 400,
        retryable: false,
      });
    }
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const raw = (await this.redis.eval(
      LUA_IDEMPOTENCY_BEGIN_SCRIPT,
      1,
      this.formatKey(scopeKey),
      requestHash,
      String(ttl),
    )) as [string, string?, string?];

    const tag = raw[0];
    if (tag === "acquired") {
      return { status: "acquired" };
    }
    if (tag === "in_flight") {
      return { status: "in_flight" };
    }
    if (tag === "completed") {
      return {
        status: "completed",
        statusCode: Number(raw[1] ?? 200),
        bodyJson: String(raw[2] ?? ""),
      };
    }
    return { status: "conflict" };
  }

  async complete(
    scopeKey: string,
    requestHash: string,
    statusCode: number,
    bodyJson: string,
    ttlSeconds: number,
  ): Promise<void> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const ok = await this.redis.eval(
      LUA_IDEMPOTENCY_COMPLETE_SCRIPT,
      1,
      this.formatKey(scopeKey),
      requestHash,
      String(Math.floor(statusCode)),
      bodyJson,
      String(ttl),
    );
    if (Number(ok) !== 1) {
      throw new AppError({
        code: "IDEMPOTENCY_CONFLICT",
        message: "幂等键对应的请求载荷与先前记录不一致。",
        statusCode: 409,
        retryable: false,
      });
    }
  }

  async abort(scopeKey: string): Promise<void> {
    await this.redis.eval(
      LUA_IDEMPOTENCY_ABORT_SCRIPT,
      1,
      this.formatKey(scopeKey),
    );
  }
}
