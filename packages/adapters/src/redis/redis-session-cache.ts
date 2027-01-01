import type { CachedSessionEntry, SessionCache } from "@agent-meal/core";
import type { Redis } from "ioredis";

export interface RedisSessionCacheOptions {
  sessionKeyPrefix?: string;
  userSessionsKeyPrefix?: string;
  userIndexMinTtlSeconds?: number;
}

function normalizeCachedSessionEntry(value: unknown): CachedSessionEntry | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.expiresAt !== "string" || !obj.expiresAt) return null;
  if (!obj.user || typeof obj.user !== "object") return null;
  const user = obj.user as Record<string, unknown>;
  if (
    typeof user.id !== "string" ||
    typeof user.username !== "string" ||
    (user.role !== "admin" && user.role !== "user") ||
    (user.status !== "active" && user.status !== "disabled") ||
    typeof user.createdAt !== "string" ||
    typeof user.updatedAt !== "string"
  ) {
    return null;
  }
  const email = typeof user.email === "string" ? user.email : null;
  const emailVerifiedAt =
    typeof user.emailVerifiedAt === "string" ? user.emailVerifiedAt : null;
  return {
    expiresAt: obj.expiresAt,
    user: {
      id: user.id,
      username: user.username,
      email,
      emailVerifiedAt,
      role: user.role,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    },
  };
}

/**
 * Redis-backed active session read-through cache with immediate revocation (ADR 0048).
 * - `session:<tokenHash>` stores serialized `{ user, expiresAt }` with short TTL (default 300s).
 * - `user:sessions:<userId>` maintains a Set index of cached token hashes for that user so
 *   admin account suspension can evict all active sessions across API replicas in one round-trip.
 */
export class RedisSessionCache implements SessionCache {
  private readonly sessionKeyPrefix: string;
  private readonly userSessionsKeyPrefix: string;
  private readonly userIndexMinTtlSeconds: number;

  constructor(
    private readonly redis: Redis,
    options: RedisSessionCacheOptions = {},
  ) {
    this.sessionKeyPrefix = options.sessionKeyPrefix ?? "session:";
    this.userSessionsKeyPrefix =
      options.userSessionsKeyPrefix ?? "user:sessions:";
    this.userIndexMinTtlSeconds = Math.max(
      60,
      Math.floor(options.userIndexMinTtlSeconds ?? 600),
    );
  }

  private sessionKey(tokenHash: string): string {
    return `${this.sessionKeyPrefix}${tokenHash}`;
  }

  private userSessionsKey(userId: string): string {
    return `${this.userSessionsKeyPrefix}${userId}`;
  }

  async get(tokenHash: string): Promise<CachedSessionEntry | null> {
    const raw = await this.redis.get(this.sessionKey(tokenHash));
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return normalizeCachedSessionEntry(parsed);
    } catch {
      return null;
    }
  }

  async set(
    tokenHash: string,
    entry: CachedSessionEntry,
    ttlSeconds: number,
  ): Promise<void> {
    const ttl = Math.floor(ttlSeconds);
    if (ttl <= 0) return;

    const indexTtl = Math.max(ttl + 60, this.userIndexMinTtlSeconds);
    const pipeline = this.redis.pipeline();
    pipeline.set(this.sessionKey(tokenHash), JSON.stringify(entry), "EX", ttl);
    pipeline.sadd(this.userSessionsKey(entry.user.id), tokenHash);
    pipeline.expire(this.userSessionsKey(entry.user.id), indexTtl);
    await pipeline.exec();
  }

  async delete(tokenHash: string, userId?: string): Promise<void> {
    if (userId) {
      const pipeline = this.redis.pipeline();
      pipeline.del(this.sessionKey(tokenHash));
      pipeline.srem(this.userSessionsKey(userId), tokenHash);
      await pipeline.exec();
      return;
    }
    await this.redis.del(this.sessionKey(tokenHash));
  }

  async deleteAllForUser(userId: string): Promise<void> {
    const setKey = this.userSessionsKey(userId);
    const tokenHashes = await this.redis.smembers(setKey);
    const pipeline = this.redis.pipeline();
    for (const tokenHash of tokenHashes) {
      pipeline.del(this.sessionKey(tokenHash));
    }
    pipeline.del(setKey);
    await pipeline.exec();
  }
}
