import crypto from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  createRedisClient,
  pingRedis,
  RedisDistributedLock,
  RedisEmailVerificationStore,
  RedisIdempotencyStore,
  RedisPubSub,
  RedisSessionCache,
  RedisSlidingWindowRateLimiter,
} from "../../src/redis/index.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

describe("Redis coordination adapters integration", () => {
  const ns = `test:${crypto.randomUUID()}:`;
  const redis = createRedisClient({ url: REDIS_URL });
  const pubsub = new RedisPubSub({
    url: REDIS_URL,
    runEventsKeyPrefix: `${ns}run:events:`,
  });

  const lock = new RedisDistributedLock(redis, { keyPrefix: `${ns}lock:` });
  const rateLimiter = new RedisSlidingWindowRateLimiter(redis, {
    keyPrefix: `${ns}rl:`,
  });
  const idempotency = new RedisIdempotencyStore(redis, {
    keyPrefix: `${ns}idem:`,
  });
  const sessionCache = new RedisSessionCache(redis, {
    sessionKeyPrefix: `${ns}session:`,
    userSessionsKeyPrefix: `${ns}user:sessions:`,
  });
  const emailVerifyStore = new RedisEmailVerificationStore(redis, {
    keyPrefix: `${ns}email_verify:`,
  });

  afterAll(async () => {
    await pubsub.close();
    await redis.quit();
  }, 15_000);

  it("pings Redis health check", async () => {
    expect(await pingRedis(redis)).toBe(true);
    expect(await pubsub.checkHealth()).toBe(true);
  });

  it("enforces distributed lock ownership on acquire, contention, renew, and release", async () => {
    const key = "conv-1";
    const handle = await lock.acquire(key, 400);
    expect(handle).not.toBeNull();
    expect(handle?.key).toBe(key);

    // Contention while held
    const contended = await lock.acquire(key, 400);
    expect(contended).toBeNull();

    // Wrong owner cannot release or renew
    expect(
      await lock.release({ key, ownerToken: "wrong-owner-token" }),
    ).toBe(false);
    expect(
      await lock.renew({ key, ownerToken: "wrong-owner-token" }, 1000),
    ).toBe(false);
    expect(await lock.acquire(key, 400)).toBeNull();

    // Valid owner can renew and release
    expect(await lock.renew(handle!, 1500)).toBe(true);
    expect(await lock.release(handle!)).toBe(true);

    // Releasing twice returns false
    expect(await lock.release(handle!)).toBe(false);

    // Re-acquiring succeeds after release
    const nextHandle = await lock.acquire(key, 150);
    expect(nextHandle).not.toBeNull();
    expect(nextHandle?.ownerToken).not.toBe(handle?.ownerToken);

    // Lock auto-expires after TTL
    await new Promise((r) => setTimeout(r, 220));
    const afterExpiry = await lock.acquire(key, 400);
    expect(afterExpiry).not.toBeNull();
    await lock.release(afterExpiry!);
  }, 15_000);

  it("enforces sliding window rate limits under concurrent bursts and resets after window", async () => {
    const key = "user-burst";
    const baseNow = Date.now();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        rateLimiter.consume(key, 5, 1_500, baseNow),
      ),
    );

    const allowedCount = results.filter((r) => r.allowed).length;
    const blockedCount = results.filter((r) => !r.allowed).length;
    expect(allowedCount).toBe(5);
    expect(blockedCount).toBe(3);

    const afterWindow = await rateLimiter.consume(
      key,
      5,
      1_500,
      baseNow + 1_501,
    );
    expect(afterWindow.allowed).toBe(true);
    expect(afterWindow.remaining).toBe(4);
  }, 15_000);

  it("implements idempotency state machine: acquired -> in_flight -> completed replay, conflict, and abort", async () => {
    const scope = "POST:/api/v1/receipt-jobs:k1";
    const hashA = "sha256:aaa";
    const hashB = "sha256:bbb";

    expect(await idempotency.begin(scope, hashA, 60)).toEqual({
      status: "acquired",
    });
    expect(await idempotency.begin(scope, hashA, 60)).toEqual({
      status: "in_flight",
    });
    expect(await idempotency.begin(scope, hashB, 60)).toEqual({
      status: "conflict",
    });

    const bodyJson = JSON.stringify({ jobId: "job-1", status: "queued" });
    await idempotency.complete(scope, hashA, 202, bodyJson, 60);

    expect(await idempotency.begin(scope, hashA, 60)).toEqual({
      status: "completed",
      statusCode: 202,
      bodyJson,
    });
    expect(await idempotency.begin(scope, hashB, 60)).toEqual({
      status: "conflict",
    });

    // Abort unlocks failed in-flight request
    const scope2 = "POST:/api/v1/receipt-jobs:k2";
    expect(await idempotency.begin(scope2, hashA, 60)).toEqual({
      status: "acquired",
    });
    await idempotency.abort(scope2);
    expect(await idempotency.begin(scope2, hashA, 60)).toEqual({
      status: "acquired",
    });
  }, 15_000);

  it("delivers PubSub messages across dedicated connections and buffers ordered run events", async () => {
    const channel = `${ns}conv:events:run-1`;
    const received1: string[] = [];
    const received2: string[] = [];

    const unsub1 = await pubsub.subscribe(channel, (msg) => received1.push(msg));
    const unsub2 = await pubsub.subscribe(channel, (msg) => received2.push(msg));

    await pubsub.publish(channel, JSON.stringify({ seq: 1 }));
    await pubsub.publish(channel, JSON.stringify({ seq: 2 }));

    await viWaitFor(() => {
      expect(received1).toHaveLength(2);
      expect(received2).toHaveLength(2);
    }, 5_000);

    await unsub1();
    await pubsub.publish(channel, JSON.stringify({ seq: 3 }));

    await viWaitFor(() => {
      expect(received2).toHaveLength(3);
    }, 5_000);
    expect(received1).toHaveLength(2);
    await unsub2();

    // Active run replay buffer
    await pubsub.appendRunEvent("run-1", JSON.stringify({ seq: 1 }), 60);
    await pubsub.appendRunEvent("run-1", JSON.stringify({ seq: 2 }), 60);
    const replay = await pubsub.readRunEvents("run-1", 0, -1);
    expect(replay.map((x) => JSON.parse(x))).toEqual([{ seq: 1 }, { seq: 2 }]);
    await pubsub.deleteRunEvents("run-1");
  }, 15_000);

  it("caches active sessions with short TTL and supports single and per-user immediate revocation", async () => {
    const user = {
      id: "usr_cache_test",
      username: "cacheuser",
      email: "cacheuser@example.com",
      emailVerifiedAt: "2026-12-25T00:00:00.000Z",
      role: "user" as const,
      status: "active" as const,
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    };
    const expiresAt = "2027-01-01T00:00:00.000Z";

    expect(await sessionCache.get("hash_1")).toBeNull();
    await sessionCache.set("hash_1", { user, expiresAt }, 30);
    await sessionCache.set("hash_2", { user, expiresAt }, 30);
    await sessionCache.set("hash_3", { user, expiresAt }, 30);

    expect(await sessionCache.get("hash_1")).toEqual({ user, expiresAt });

    // Single session eviction (logout)
    await sessionCache.delete("hash_1", user.id);
    expect(await sessionCache.get("hash_1")).toBeNull();
    expect(await sessionCache.get("hash_2")).toEqual({ user, expiresAt });

    // Batch per-user eviction (admin disable)
    await sessionCache.deleteAllForUser(user.id);
    expect(await sessionCache.get("hash_2")).toBeNull();
    expect(await sessionCache.get("hash_3")).toBeNull();

    // Short TTL auto-expiry
    await sessionCache.set("hash_ttl", { user, expiresAt }, 1);
    expect(await sessionCache.get("hash_ttl")).toEqual({ user, expiresAt });
    await new Promise((r) => setTimeout(r, 1_150));
    expect(await sessionCache.get("hash_ttl")).toBeNull();
  }, 15_000);

  it("atomically manages email OTP cooldown, attempt lock, and single-use consumption via Lua", async () => {
    const email = "lua-otp@example.com";
    expect(await emailVerifyStore.acquireCooldown("register", email, 30)).toBe(true);
    expect(await emailVerifyStore.acquireCooldown("register", email, 30)).toBe(false);
    await emailVerifyStore.releaseCooldown("register", email);
    expect(await emailVerifyStore.acquireCooldown("register", email, 30)).toBe(true);

    await emailVerifyStore.saveChallenge("register", email, "expected_hash_1", 30, 2);
    expect(
      await emailVerifyStore.verifyAndConsume("register", email, "wrong_hash"),
    ).toEqual({ status: "invalid", remainingAttempts: 1 });
    expect(
      await emailVerifyStore.verifyAndConsume("register", email, "expected_hash_1"),
    ).toEqual({ status: "verified" });
    // Single-use: replay returns not_found
    expect(
      await emailVerifyStore.verifyAndConsume("register", email, "expected_hash_1"),
    ).toEqual({ status: "not_found" });

    // Locking after maxAttempts
    await emailVerifyStore.saveChallenge("register", email, "expected_hash_2", 30, 2);
    expect(
      await emailVerifyStore.verifyAndConsume("register", email, "bad_1"),
    ).toEqual({ status: "invalid", remainingAttempts: 1 });
    expect(
      await emailVerifyStore.verifyAndConsume("register", email, "bad_2"),
    ).toEqual({ status: "locked" });
    expect(
      await emailVerifyStore.verifyAndConsume("register", email, "expected_hash_2"),
    ).toEqual({ status: "not_found" });
  }, 15_000);
});

async function viWaitFor(fn: () => void, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fn();
      return;
    } catch (err) {
      if (Date.now() >= deadline) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  }
}
