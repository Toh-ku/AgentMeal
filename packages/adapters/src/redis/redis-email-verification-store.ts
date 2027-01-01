import crypto from "node:crypto";
import type {
  EmailVerificationPurpose,
  EmailVerificationStore,
  VerifyEmailCodeResult,
} from "@agent-meal/core";
import type { Redis } from "ioredis";

export interface RedisEmailVerificationStoreOptions {
  keyPrefix?: string;
}

// Atomic verify-and-consume script to prevent concurrent OTP replay or race conditions.
// KEYS[1] = challenge key
// ARGV[1] = expected codeHash
// Returns: [status, remainingAttempts]
const VERIFY_AND_CONSUME_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return {'not_found', 0}
end

local ok, data = pcall(cjson.decode, raw)
if not ok or type(data) ~= 'table' or type(data.codeHash) ~= 'string' then
  redis.call('DEL', KEYS[1])
  return {'not_found', 0}
end

if data.codeHash == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return {'verified', 0}
end

local attempts = tonumber(data.attempts or 0) + 1
local maxAttempts = tonumber(data.maxAttempts or 5)
if attempts >= maxAttempts then
  redis.call('DEL', KEYS[1])
  return {'locked', 0}
end

local pttl = redis.call('PTTL', KEYS[1])
if pttl <= 0 then
  redis.call('DEL', KEYS[1])
  return {'not_found', 0}
end

data.attempts = attempts
redis.call('SET', KEYS[1], cjson.encode(data), 'PX', pttl)
return {'invalid', maxAttempts - attempts}
`;

function hashEmailKey(normalizedEmail: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizedEmail.trim().toLowerCase(), "utf8")
    .digest("hex");
}

/**
 * Redis-backed OTP challenge and resend-cooldown store (ADR 0053).
 * Uses SHA-256 hashed email keys so raw email addresses do not leak into Redis key names.
 */
export class RedisEmailVerificationStore implements EmailVerificationStore {
  private readonly keyPrefix: string;

  constructor(
    private readonly redis: Redis,
    options: RedisEmailVerificationStoreOptions = {},
  ) {
    this.keyPrefix = options.keyPrefix ?? "email_verify:";
  }

  private challengeKey(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
  ): string {
    return `${this.keyPrefix}challenge:${purpose}:${hashEmailKey(normalizedEmail)}`;
  }

  private cooldownKey(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
  ): string {
    return `${this.keyPrefix}cooldown:${purpose}:${hashEmailKey(normalizedEmail)}`;
  }

  async acquireCooldown(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const res = await this.redis.set(
      this.cooldownKey(purpose, normalizedEmail),
      "1",
      "EX",
      ttl,
      "NX",
    );
    return res === "OK";
  }

  async releaseCooldown(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
  ): Promise<void> {
    await this.redis.del(this.cooldownKey(purpose, normalizedEmail));
  }

  async saveChallenge(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
    codeHash: string,
    ttlSeconds: number,
    maxAttempts: number,
  ): Promise<void> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const payload = JSON.stringify({
      codeHash,
      attempts: 0,
      maxAttempts: Math.max(1, Math.floor(maxAttempts)),
    });
    await this.redis.set(
      this.challengeKey(purpose, normalizedEmail),
      payload,
      "EX",
      ttl,
    );
  }

  async verifyAndConsume(
    purpose: EmailVerificationPurpose,
    normalizedEmail: string,
    codeHash: string,
  ): Promise<VerifyEmailCodeResult> {
    const res = (await this.redis.eval(
      VERIFY_AND_CONSUME_LUA,
      1,
      this.challengeKey(purpose, normalizedEmail),
      codeHash,
    )) as [string, number];

    const status = res?.[0];
    const remaining = Number(res?.[1] ?? 0);
    if (status === "verified") {
      return { status: "verified" };
    }
    if (status === "locked") {
      return { status: "locked" };
    }
    if (status === "invalid") {
      return { status: "invalid", remainingAttempts: Math.max(0, remaining) };
    }
    return { status: "not_found" };
  }
}
