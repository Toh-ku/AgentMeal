import crypto from "node:crypto";
import type { Redis } from "ioredis";
import {
  AppError,
  type DistributedLock,
  type DistributedLockHandle,
} from "@agent-meal/core";

const LUA_RENEW_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

const LUA_RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export interface RedisDistributedLockOptions {
  keyPrefix?: string;
}

export class RedisDistributedLock implements DistributedLock {
  private readonly redis: Redis;
  private readonly keyPrefix: string;

  constructor(redis: Redis, options: RedisDistributedLockOptions = {}) {
    this.redis = redis;
    this.keyPrefix = options.keyPrefix ?? "lock:";
  }

  private formatKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async acquire(
    key: string,
    ttlMs: number,
  ): Promise<DistributedLockHandle | null> {
    if (!key) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "分布式锁 key 不能为空。",
        statusCode: 400,
        retryable: false,
      });
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "分布式锁 ttlMs 必须为正整数。",
        statusCode: 400,
        retryable: false,
      });
    }

    const ttl = Math.floor(ttlMs);
    const ownerToken = crypto.randomUUID();
    const redisKey = this.formatKey(key);
    const res = await this.redis.set(redisKey, ownerToken, "PX", ttl, "NX");
    if (res !== "OK") {
      return null;
    }

    return {
      key,
      ownerToken,
      expiresAtMs: Date.now() + ttl,
    };
  }

  async renew(
    handle: Pick<DistributedLockHandle, "key" | "ownerToken">,
    ttlMs: number,
  ): Promise<boolean> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return false;
    }
    const ttl = Math.floor(ttlMs);
    const res = await this.redis.eval(
      LUA_RENEW_SCRIPT,
      1,
      this.formatKey(handle.key),
      handle.ownerToken,
      String(ttl),
    );
    return Number(res) === 1;
  }

  async release(
    handle: Pick<DistributedLockHandle, "key" | "ownerToken">,
  ): Promise<boolean> {
    const res = await this.redis.eval(
      LUA_RELEASE_SCRIPT,
      1,
      this.formatKey(handle.key),
      handle.ownerToken,
    );
    return Number(res) === 1;
  }
}
