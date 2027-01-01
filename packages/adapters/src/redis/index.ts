import { Redis, type RedisOptions } from "ioredis";

export * from "./redis-lock.js";
export * from "./redis-rate-limiter.js";
export * from "./redis-idempotency.js";
export * from "./redis-pubsub.js";
export * from "./redis-session-cache.js";
export * from "./redis-email-verification-store.js";

export interface CreateRedisClientOptions {
  url?: string;
  redisOptions?: RedisOptions;
}

export function createRedisClient(options: CreateRedisClientOptions = {}): Redis {
  const url = options.url ?? process.env.REDIS_URL ?? "redis://localhost:6379";
  return new Redis(url, {
    maxRetriesPerRequest: 3,
    ...options.redisOptions,
  });
}

export async function pingRedis(client: Redis): Promise<boolean> {
  try {
    return (await client.ping()) === "PONG";
  } catch {
    return false;
  }
}
