import crypto from "node:crypto";
import { AppError, type RateLimiter } from "@agent-meal/core";
import type { createRedisClient } from "@agent-meal/adapters";

type RedisClient = ReturnType<typeof createRedisClient>;

const LUA_TOKEN_RESERVE_SCRIPT = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local reserveTokens = tonumber(ARGV[4])
local memberId = ARGV[5]
local windowStart = nowMs - windowMs

redis.call("ZREMRANGEBYSCORE", key, "-inf", windowStart)
local entries = redis.call("ZRANGE", key, 0, -1, "WITHSCORES")
local usedTokens = 0
local oldestScore = nil

for i = 1, #entries, 2 do
  local rawMember = entries[i]
  local score = tonumber(entries[i + 1])
  if not oldestScore then
    oldestScore = score
  end
  local sep = string.find(rawMember, ":", 1, true)
  if sep then
    local val = tonumber(string.sub(rawMember, sep + 1))
    if val then
      usedTokens = usedTokens + val
    end
  end
end

if usedTokens >= limit or (usedTokens + reserveTokens) > limit then
  local resetAtMs = nowMs + windowMs
  if oldestScore then
    resetAtMs = oldestScore + windowMs
  end
  redis.call("PEXPIRE", key, windowMs)
  return { 0, math.max(0, limit - usedTokens), tostring(resetAtMs) }
end

redis.call("ZADD", key, nowMs, memberId .. ":" .. tostring(reserveTokens))
redis.call("PEXPIRE", key, windowMs)
return { 1, math.max(0, limit - usedTokens - reserveTokens), tostring(nowMs + windowMs) }
`;

const LUA_TOKEN_SETTLE_SCRIPT = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local memberPrefix = ARGV[3] .. ":"
local actualTokens = tonumber(ARGV[4])

local entries = redis.call("ZRANGE", key, 0, -1)
for _, rawMember in ipairs(entries) do
  if string.sub(rawMember, 1, #memberPrefix) == memberPrefix then
    redis.call("ZREM", key, rawMember)
  end
end

if actualTokens > 0 then
  redis.call("ZADD", key, nowMs, memberPrefix .. tostring(actualTokens))
  redis.call("PEXPIRE", key, windowMs)
end

return 1
`;

export interface GatewayRateLimitConfig {
  /** Max requests per user per window (0 or undefined disables request count limit) */
  requestsPerWindow?: number;
  /** Max total tokens per user per window (0 or undefined disables token limit) */
  tokensPerWindow?: number;
  /** Sliding window duration in ms (default 60_000) */
  windowMs?: number;
  /** Key prefix for token sliding window */
  tokenKeyPrefix?: string;
}

export interface TokenRateLease {
  key: string;
  memberId: string;
  windowMs: number;
  settle(actualTokens: number): Promise<void>;
  release(): Promise<void>;
}

export class RedisTokenRateLimiter {
  private readonly keyPrefix: string;

  constructor(
    private readonly redis: RedisClient,
    options?: { keyPrefix?: string },
  ) {
    this.keyPrefix = options?.keyPrefix ?? "gw:ratelimit:tokens:";
  }

  async acquire(
    userId: string,
    estimatedTokens: number,
    limit: number,
    windowMs: number,
    nowMs: number = Date.now(),
  ): Promise<{
    allowed: boolean;
    remaining: number;
    resetAtMs: number;
    lease?: TokenRateLease;
  }> {
    const safeEstimate = Math.max(1, Math.trunc(estimatedTokens));
    const safeLimit = Math.max(1, Math.trunc(limit));
    const safeWindow = Math.max(100, Math.trunc(windowMs));
    const key = `${this.keyPrefix}${userId}`;
    const memberId = crypto.randomUUID().replace(/-/g, "");

    const raw = (await this.redis.eval(
      LUA_TOKEN_RESERVE_SCRIPT,
      1,
      key,
      String(Math.floor(nowMs)),
      String(safeWindow),
      String(safeLimit),
      String(safeEstimate),
      memberId,
    )) as [number | string, number | string, number | string];

    const allowed = Number(raw[0]) === 1;
    const remaining = Math.max(0, Number(raw[1]));
    const resetAtMs = Number(raw[2]);

    if (!allowed) {
      return { allowed: false, remaining, resetAtMs };
    }

    let settled = false;
    const lease: TokenRateLease = {
      key,
      memberId,
      windowMs: safeWindow,
      settle: async (actualTokens: number) => {
        if (settled) return;
        settled = true;
        const safeActual = Math.max(0, Math.trunc(actualTokens));
        await this.redis.eval(
          LUA_TOKEN_SETTLE_SCRIPT,
          1,
          key,
          String(Date.now()),
          String(safeWindow),
          memberId,
          String(safeActual),
        );
      },
      release: async () => {
        if (settled) return;
        settled = true;
        await this.redis.eval(
          LUA_TOKEN_SETTLE_SCRIPT,
          1,
          key,
          String(Date.now()),
          String(safeWindow),
          memberId,
          "0",
        );
      },
    };

    return { allowed: true, remaining, resetAtMs, lease };
  }
}

export class GatewayRateLimiter {
  private readonly requestsPerWindow: number;
  private readonly tokensPerWindow: number;
  private readonly windowMs: number;
  private readonly tokenLimiter?: RedisTokenRateLimiter;

  constructor(params: {
    requestRateLimiter?: RateLimiter;
    redis?: RedisClient;
    config?: GatewayRateLimitConfig;
  }) {
    this.requestRateLimiter = params.requestRateLimiter;
    this.requestsPerWindow = params.config?.requestsPerWindow ?? 0;
    this.tokensPerWindow = params.config?.tokensPerWindow ?? 0;
    this.windowMs = params.config?.windowMs ?? 60_000;
    this.tokenLimiter = params.redis
      ? new RedisTokenRateLimiter(params.redis, {
          keyPrefix: params.config?.tokenKeyPrefix,
        })
      : undefined;
  }

  private readonly requestRateLimiter?: RateLimiter;

  async checkAndReserve(params: {
    userId: string;
    estimatedTokens: number;
  }): Promise<TokenRateLease | null> {
    if (this.requestRateLimiter && this.requestsPerWindow > 0) {
      const reqRes = await this.requestRateLimiter.consume(
        `gw:req:${params.userId}`,
        this.requestsPerWindow,
        this.windowMs,
      );
      if (!reqRes.allowed) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((reqRes.resetAtMs - Date.now()) / 1000),
        );
        throw new AppError({
          code: "RATE_LIMITED",
          message: "模型网关请求频率超过限制，请稍后重试。",
          statusCode: 429,
          retryable: true,
          details: {
            limitType: "requests",
            remaining: reqRes.remaining,
            retryAfterSeconds,
          },
        });
      }
    }

    if (this.tokenLimiter && this.tokensPerWindow > 0) {
      const tokRes = await this.tokenLimiter.acquire(
        params.userId,
        params.estimatedTokens,
        this.tokensPerWindow,
        this.windowMs,
      );
      if (!tokRes.allowed) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((tokRes.resetAtMs - Date.now()) / 1000),
        );
        throw new AppError({
          code: "RATE_LIMITED",
          message: "账号 Token 速率超过网关滑动窗口限制，请稍后重试。",
          statusCode: 429,
          retryable: true,
          details: {
            limitType: "tokens",
            remainingTokens: tokRes.remaining,
            retryAfterSeconds,
          },
        });
      }
      return tokRes.lease ?? null;
    }

    return null;
  }
}
