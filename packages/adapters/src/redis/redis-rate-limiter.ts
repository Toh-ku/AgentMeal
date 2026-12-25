import crypto from "node:crypto";
import type { Redis } from "ioredis";
import { AppError, type RateLimiter } from "@agent-meal/core";

const LUA_SLIDING_WINDOW_SCRIPT = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local windowStart = nowMs - windowMs

redis.call("ZREMRANGEBYSCORE", key, "-inf", windowStart)
local currentCount = redis.call("ZCARD", key)

if currentCount < limit then
  redis.call("ZADD", key, nowMs, member)
  redis.call("PEXPIRE", key, windowMs)
  local remaining = limit - currentCount - 1
  return { 1, remaining, tostring(nowMs + windowMs) }
end

local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
local resetAtMs = nowMs + windowMs
if oldest and oldest[2] then
  resetAtMs = tonumber(oldest[2]) + windowMs
end
redis.call("PEXPIRE", key, windowMs)
return { 0, 0, tostring(resetAtMs) }
`;

export interface RedisSlidingWindowRateLimiterOptions {
  keyPrefix?: string;
}

export class RedisSlidingWindowRateLimiter implements RateLimiter {
  private readonly redis: Redis;
  private readonly keyPrefix: string;

  constructor(
    redis: Redis,
    options: RedisSlidingWindowRateLimiterOptions = {},
  ) {
    this.redis = redis;
    this.keyPrefix = options.keyPrefix ?? "ratelimit:";
  }

  async consume(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number = Date.now(),
  ): Promise<{
    allowed: boolean;
    remaining: number;
    resetAtMs: number;
  }> {
    if (!key) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "限流 key 不能为空。",
        statusCode: 400,
        retryable: false,
      });
    }
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "限流 limit 与 windowMs 必须为正数。",
        statusCode: 400,
        retryable: false,
      });
    }

    const member = `${Math.floor(nowMs)}:${crypto.randomUUID()}`;
    const raw = (await this.redis.eval(
      LUA_SLIDING_WINDOW_SCRIPT,
      1,
      `${this.keyPrefix}${key}`,
      String(Math.floor(nowMs)),
      String(Math.floor(windowMs)),
      String(Math.floor(limit)),
      member,
    )) as [number | string, number | string, number | string];

    return {
      allowed: Number(raw[0]) === 1,
      remaining: Math.max(0, Number(raw[1])),
      resetAtMs: Number(raw[2]),
    };
  }
}
