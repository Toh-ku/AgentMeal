import { Redis, type RedisOptions } from "ioredis";
import type { PubSub } from "@agent-meal/core";

export interface RedisPubSubOptions {
  url?: string;
  redisOptions?: RedisOptions;
  publisher?: Redis;
  subscriber?: Redis;
  runEventsKeyPrefix?: string;
}

export class RedisPubSub implements PubSub {
  readonly publisher: Redis;
  readonly subscriber: Redis;

  private readonly ownsClients: boolean;
  private readonly runEventsKeyPrefix: string;
  private readonly listeners = new Map<string, Set<(message: string) => void>>();
  private readonly messageHandler: (channel: string, message: string) => void;

  constructor(options: RedisPubSubOptions = {}) {
    if (options.publisher && options.subscriber) {
      this.publisher = options.publisher;
      this.subscriber = options.subscriber;
      this.ownsClients = false;
    } else {
      const url = options.url ?? process.env.REDIS_URL ?? "redis://localhost:6379";
      const baseOpts: RedisOptions = {
        maxRetriesPerRequest: 3,
        ...options.redisOptions,
      };
      this.publisher = options.publisher ?? new Redis(url, baseOpts);
      this.subscriber = options.subscriber ?? new Redis(url, {
        ...baseOpts,
        // Subscriber connection stays in pubsub mode; avoid failing blocked reads
        maxRetriesPerRequest: null,
      });
      this.ownsClients = !options.publisher && !options.subscriber;
    }

    this.runEventsKeyPrefix = options.runEventsKeyPrefix ?? "run:events:";
    this.messageHandler = (channel: string, message: string) => {
      const handlers = this.listeners.get(channel);
      if (!handlers || handlers.size === 0) return;
      for (const handler of [...handlers]) {
        try {
          handler(message);
        } catch {
          // Isolate listener errors so sibling subscribers continue receiving
        }
      }
    };

    this.subscriber.on("message", this.messageHandler);
  }

  async publish(channel: string, message: string): Promise<void> {
    await this.publisher.publish(channel, message);
  }

  async subscribe(
    channel: string,
    onMessage: (message: string) => void,
  ): Promise<() => Promise<void>> {
    let handlers = this.listeners.get(channel);
    const isFirstForChannel = !handlers || handlers.size === 0;
    if (!handlers) {
      handlers = new Set();
      this.listeners.set(channel, handlers);
    }
    handlers.add(onMessage);

    if (isFirstForChannel) {
      try {
        await this.subscriber.subscribe(channel);
      } catch (err) {
        handlers.delete(onMessage);
        if (handlers.size === 0) {
          this.listeners.delete(channel);
        }
        throw err;
      }
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;

      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(onMessage);
      if (current.size === 0) {
        this.listeners.delete(channel);
        try {
          await this.subscriber.unsubscribe(channel);
        } catch {
          // Ignore unsubscribe errors if connection is already closing
        }
      }
    };
  }

  async appendRunEvent(
    runId: string,
    payload: string,
    ttlSeconds: number = 600,
  ): Promise<number> {
    const key = `${this.runEventsKeyPrefix}${runId}`;
    const pipeline = this.publisher.multi();
    pipeline.rpush(key, payload);
    pipeline.expire(key, Math.max(1, Math.floor(ttlSeconds)));
    const results = await pipeline.exec();
    const rpushResult = results?.[0];
    if (!rpushResult || rpushResult[0]) {
      throw rpushResult?.[0] ?? new Error("Failed to append run event");
    }
    return Number(rpushResult[1] ?? 0);
  }

  /**
   * Single-RTT pipelined append + TTL refresh + Pub/Sub publish + optional active-key update
   * for live SSE streaming tokens.
   */
  async appendAndPublishRunEvent(params: {
    runId: string;
    channel: string;
    payload: string;
    ttlSeconds?: number;
    activeKey?: string;
    activeValue?: string;
    activeTtlSeconds?: number;
  }): Promise<number> {
    const key = `${this.runEventsKeyPrefix}${params.runId}`;
    const ttl = Math.max(1, Math.floor(params.ttlSeconds ?? 600));
    const pipeline = this.publisher.pipeline();
    pipeline.rpush(key, params.payload);
    pipeline.expire(key, ttl);
    pipeline.publish(params.channel, params.payload);
    if (params.activeKey && params.activeValue !== undefined) {
      pipeline.set(
        params.activeKey,
        params.activeValue,
        "EX",
        Math.max(1, Math.floor(params.activeTtlSeconds ?? 120)),
      );
    }
    const results = await pipeline.exec();
    const rpushResult = results?.[0];
    if (!rpushResult || rpushResult[0]) {
      throw rpushResult?.[0] ?? new Error("Failed to append and publish run event");
    }
    return Number(rpushResult[1] ?? 0);
  }

  async readRunEvents(
    runId: string,
    start: number = 0,
    stop: number = -1,
  ): Promise<string[]> {
    const key = `${this.runEventsKeyPrefix}${runId}`;
    return this.publisher.lrange(key, start, stop);
  }

  async deleteRunEvents(runId: string): Promise<void> {
    await this.publisher.del(`${this.runEventsKeyPrefix}${runId}`);
  }

  async checkHealth(): Promise<boolean> {
    try {
      return (await this.publisher.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.subscriber.off("message", this.messageHandler);
    this.listeners.clear();
    if (this.ownsClients) {
      await Promise.allSettled([
        this.publisher.quit(),
        this.subscriber.quit(),
      ]);
    }
  }
}
