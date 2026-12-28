import {
  Kafka,
  Partitioners,
  logLevel,
  type Admin,
  type Consumer,
  type IHeaders,
  type Producer,
} from "kafkajs";
import {
  AppError,
  redactString,
  type EventBus,
  type EventBusMessage,
  type EventBusSubscription,
  type JobQueue,
} from "@agent-meal/core";

export const KAFKA_TOPICS = {
  CONVERSATION_COMMANDS: "conversation.commands",
  CONVERSATION_EVENTS: "conversation.events",
  RECEIPT_JOBS: "receipt.jobs",
  RECEIPT_JOBS_DLQ: "receipt.jobs.dlq",
  OUTBOX_EVENTS: "outbox.events",
  OUTBOX_EVENTS_DLQ: "outbox.events.dlq",
} as const;

export const DEFAULT_AGENTMEAL_TOPICS = [
  KAFKA_TOPICS.CONVERSATION_COMMANDS,
  KAFKA_TOPICS.CONVERSATION_EVENTS,
  KAFKA_TOPICS.RECEIPT_JOBS,
  KAFKA_TOPICS.RECEIPT_JOBS_DLQ,
  KAFKA_TOPICS.OUTBOX_EVENTS,
  KAFKA_TOPICS.OUTBOX_EVENTS_DLQ,
] as const;

export interface TopicSpec {
  topic: string;
  numPartitions?: number;
  replicationFactor?: number;
}

export interface KafkaEventBusOptions {
  brokers?: string[];
  clientId?: string;
  logLevel?: logLevel;
  defaultNumPartitions?: number;
  defaultReplicationFactor?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  fromBeginning?: boolean;
  sessionTimeout?: number;
  heartbeatInterval?: number;
}

function parseBrokersFromEnv(): string[] {
  const raw = process.env.KAFKA_BROKERS ?? "localhost:9094";
  const brokers = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return brokers.length > 0 ? brokers : ["localhost:9094"];
}

function normalizeHeaders(rawHeaders: IHeaders | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!rawHeaders) return result;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (typeof v === "string") {
      result[k] = v;
    } else if (Buffer.isBuffer(v)) {
      result[k] = v.toString("utf8");
    } else if (Array.isArray(v)) {
      result[k] = v
        .map((item) => (Buffer.isBuffer(item) ? item.toString("utf8") : item))
        .join(",");
    }
  }
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class KafkaEventBus implements EventBus, JobQueue {
  readonly brokers: string[];
  readonly clientId: string;

  private readonly kafka: Kafka;
  private readonly defaultNumPartitions: number;
  private readonly defaultReplicationFactor: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly fromBeginning: boolean;
  private readonly sessionTimeout: number;
  private readonly heartbeatInterval: number;

  private producer: Producer | null = null;
  private producerConnectPromise: Promise<Producer> | null = null;
  private readonly activeConsumers = new Set<Consumer>();
  private closed = false;

  constructor(options: KafkaEventBusOptions = {}) {
    this.brokers =
      options.brokers && options.brokers.length > 0
        ? options.brokers
        : parseBrokersFromEnv();
    this.clientId =
      options.clientId ?? process.env.KAFKA_CLIENT_ID ?? "agentmeal";
    this.defaultNumPartitions = options.defaultNumPartitions ?? 3;
    this.defaultReplicationFactor = options.defaultReplicationFactor ?? 1;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 100;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 5_000;
    this.fromBeginning = options.fromBeginning ?? true;
    this.sessionTimeout = options.sessionTimeout ?? 30_000;
    this.heartbeatInterval = options.heartbeatInterval ?? 3_000;

    this.kafka = new Kafka({
      clientId: this.clientId,
      brokers: this.brokers,
      logLevel: options.logLevel ?? logLevel.ERROR,
      retry: {
        initialRetryTime: 100,
        retries: 8,
      },
    });
  }

  /**
   * Kafka 3.x KRaft 在 createTopics 返回后，broker 本地分区副本管理器可能仍需数十至数百毫秒
   * 完成 leader 托管与元数据传播；在此期间立即订阅/生产可能触发 UNKNOWN_TOPIC_OR_PARTITION
   * ("This server does not host this topic-partition")。
   * 通过轮询 metadata leader/ISR 并探测 fetchTopicOffsets 确保分区真正可读写后再返回。
   */
  private async waitForTopicsReady(
    admin: Admin,
    specs: readonly TopicSpec[],
    timeoutMs: number = 15_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const topicNames = specs.map((s) => s.topic);
    let lastErr: unknown = null;

    while (Date.now() < deadline) {
      try {
        const meta = await admin.fetchTopicMetadata({ topics: topicNames });
        const byName = new Map(meta.topics.map((t) => [t.name, t]));

        let allReady = true;
        for (const spec of specs) {
          const expectedPartitions =
            spec.numPartitions ?? this.defaultNumPartitions;
          const t = byName.get(spec.topic);
          if (
            !t ||
            t.partitions.length < expectedPartitions ||
            t.partitions.some((p) => p.leader < 0 || p.isr.length === 0)
          ) {
            allReady = false;
            break;
          }
        }

        if (allReady) {
          // 实际触发一次针对分区 leader 的 LIST_OFFSETS，确保 broker 已完成本地托管
          for (const spec of specs) {
            const offsets = await admin.fetchTopicOffsets(spec.topic);
            const expectedPartitions =
              spec.numPartitions ?? this.defaultNumPartitions;
            if (offsets.length < expectedPartitions) {
              allReady = false;
              break;
            }
          }
        }

        if (allReady) {
          return;
        }
      } catch (err) {
        lastErr = err;
      }

      await sleep(100);
    }

    if (lastErr) {
      throw lastErr;
    }
    throw new AppError({
      code: "SERVICE_UNAVAILABLE",
      message: `Kafka topic 未在 ${timeoutMs}ms 内就绪：${topicNames.join(", ")}`,
      statusCode: 503,
      retryable: true,
    });
  }

  private async getConnectedProducer(): Promise<Producer> {
    if (this.closed) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "KafkaEventBus 已关闭。",
        statusCode: 503,
        retryable: false,
      });
    }
    if (this.producer) {
      return this.producer;
    }
    if (!this.producerConnectPromise) {
      const producer = this.kafka.producer({
        allowAutoTopicCreation: false,
        createPartitioner: Partitioners.DefaultPartitioner,
      });
      this.producerConnectPromise = producer
        .connect()
        .then(() => {
          this.producer = producer;
          return producer;
        })
        .catch((err) => {
          this.producerConnectPromise = null;
          throw err;
        });
    }
    return this.producerConnectPromise;
  }

  async ensureTopics(
    topics: readonly (string | TopicSpec)[] = DEFAULT_AGENTMEAL_TOPICS,
  ): Promise<void> {
    const specs: TopicSpec[] = topics.map((t) =>
      typeof t === "string" ? { topic: t } : t,
    );
    if (specs.length === 0) return;

    const admin = this.kafka.admin();
    await admin.connect();
    try {
      const existing = new Set(await admin.listTopics());
      const missing = specs.filter((s) => !existing.has(s.topic));
      if (missing.length > 0) {
        try {
          await admin.createTopics({
            waitForLeaders: true,
            topics: missing.map((s) => ({
              topic: s.topic,
              numPartitions: s.numPartitions ?? this.defaultNumPartitions,
              replicationFactor:
                s.replicationFactor ?? this.defaultReplicationFactor,
            })),
          });
        } catch (err) {
          // Ignore TopicAlreadyExists race if another worker created topics concurrently
          const after = new Set(await admin.listTopics());
          const stillMissing = missing.filter((s) => !after.has(s.topic));
          if (stillMissing.length > 0) {
            throw err;
          }
        }
      }

      await this.waitForTopicsReady(admin, specs);
    } finally {
      await admin.disconnect().catch(() => {});
    }
  }

  async checkHealth(): Promise<boolean> {
    const admin = this.kafka.admin();
    try {
      await admin.connect();
      await admin.describeCluster();
      return true;
    } catch {
      return false;
    } finally {
      await admin.disconnect().catch(() => {});
    }
  }

  async publish<T>(
    topic: string,
    key: string,
    payload: T,
    headers?: Record<string, string>,
  ): Promise<void> {
    const producer = await this.getConnectedProducer();
    await producer.send({
      topic,
      messages: [
        {
          key,
          value: JSON.stringify(payload),
          headers,
        },
      ],
    });
  }

  private async publishRaw(
    topic: string,
    key: Buffer | string | null,
    value: Buffer | string | null,
    headers: Record<string, string>,
  ): Promise<void> {
    const producer = await this.getConnectedProducer();
    await producer.send({
      topic,
      messages: [
        {
          key,
          value,
          headers,
        },
      ],
    });
  }

  async subscribe<T>(params: {
    topic: string;
    groupId: string;
    handler: (msg: EventBusMessage<T>) => Promise<void>;
    dlqTopic?: string;
    maxRetries?: number;
  }): Promise<EventBusSubscription> {
    if (this.closed) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "KafkaEventBus 已关闭。",
        statusCode: 503,
        retryable: false,
      });
    }

    const maxRetries = Math.max(0, Math.floor(params.maxRetries ?? 3));
    const consumer = this.kafka.consumer({
      groupId: params.groupId,
      allowAutoTopicCreation: false,
      sessionTimeout: this.sessionTimeout,
      heartbeatInterval: this.heartbeatInterval,
    });
    this.activeConsumers.add(consumer);

    let stopping = false;

    try {
      await consumer.connect();
      await consumer.subscribe({
        topic: params.topic,
        fromBeginning: this.fromBeginning,
      });

      const joinedPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          removeGroupJoin();
          removeCrash();
          resolve();
        }, 15_000);

        const removeGroupJoin = consumer.on(consumer.events.GROUP_JOIN, () => {
          clearTimeout(timer);
          removeGroupJoin();
          removeCrash();
          resolve();
        });

        const removeCrash = consumer.on(consumer.events.CRASH, (event) => {
          // KafkaJS 遇到可重试的元数据/协调器瞬态错误（如 KRaft 分区刚创建）会触发 restart=true 的 CRASH 并自动重连，不应提前中止订阅
          if (event.payload.restart) {
            return;
          }
          clearTimeout(timer);
          removeGroupJoin();
          removeCrash();
          reject(event.payload.error);
        });
      });

      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message, heartbeat }) => {
          if (stopping) return;

          const key = message.key ? message.key.toString("utf8") : "";
          const headers = normalizeHeaders(message.headers);
          const rawStr = message.value ? message.value.toString("utf8") : "";

          let parsed: T;
          try {
            parsed = JSON.parse(rawStr) as T;
          } catch (parseErr) {
            const errMsg =
              parseErr instanceof Error ? parseErr.message : String(parseErr);
            if (params.dlqTopic) {
              await this.publishRaw(params.dlqTopic, message.key ?? null, message.value ?? null, {
                ...headers,
                "x-dlq-original-topic": topic,
                "x-dlq-original-partition": String(partition),
                "x-dlq-original-offset": message.offset,
                "x-dlq-error-message": redactString(`Invalid JSON: ${errMsg}`).slice(0, 500),
                "x-dlq-retry-count": "0",
                "x-dlq-failed-at": new Date().toISOString(),
              });
              await consumer.commitOffsets([
                {
                  topic,
                  partition,
                  offset: (BigInt(message.offset) + 1n).toString(),
                },
              ]);
              return;
            }
            throw parseErr;
          }

          const busMsg: EventBusMessage<T> = {
            key,
            value: parsed,
            headers,
            offset: message.offset,
            partition,
          };

          let lastError: unknown = null;
          let retriesAttempted = 0;

          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (stopping) return;
            try {
              await params.handler(busMsg);
              await consumer.commitOffsets([
                {
                  topic,
                  partition,
                  offset: (BigInt(message.offset) + 1n).toString(),
                },
              ]);
              return;
            } catch (err) {
              lastError = err;
              if (attempt < maxRetries) {
                retriesAttempted = attempt + 1;
                const delayMs = Math.min(
                  this.retryMaxDelayMs,
                  this.retryBaseDelayMs * 2 ** attempt,
                );
                await heartbeat().catch(() => {});
                await sleep(delayMs);
                await heartbeat().catch(() => {});
              }
            }
          }

          if (stopping) return;

          if (params.dlqTopic) {
            const errMsg =
              lastError instanceof Error
                ? lastError.message
                : String(lastError ?? "Unknown error");
            await this.publishRaw(
              params.dlqTopic,
              message.key ?? null,
              message.value ?? null,
              {
                ...headers,
                "x-dlq-original-topic": topic,
                "x-dlq-original-partition": String(partition),
                "x-dlq-original-offset": message.offset,
                "x-dlq-error-message": redactString(errMsg).slice(0, 500),
                "x-dlq-retry-count": String(retriesAttempted),
                "x-dlq-failed-at": new Date().toISOString(),
              },
            );
            await consumer.commitOffsets([
              {
                topic,
                partition,
                offset: (BigInt(message.offset) + 1n).toString(),
              },
            ]);
            return;
          }

          throw lastError instanceof Error
            ? lastError
            : new Error(String(lastError ?? "Kafka handler failed"));
        },
      });

      await joinedPromise;
    } catch (err) {
      this.activeConsumers.delete(consumer);
      await consumer.disconnect().catch(() => {});
      throw err;
    }

    return {
      stop: async () => {
        if (stopping) return;
        stopping = true;
        this.activeConsumers.delete(consumer);
        await consumer.stop().catch(() => {});
        await consumer.disconnect().catch(() => {});
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const consumers = [...this.activeConsumers];
    this.activeConsumers.clear();
    await Promise.allSettled(
      consumers.map(async (c) => {
        await c.stop().catch(() => {});
        await c.disconnect().catch(() => {});
      }),
    );
    if (this.producer) {
      const p = this.producer;
      this.producer = null;
      this.producerConnectPromise = null;
      await p.disconnect().catch(() => {});
    } else if (this.producerConnectPromise) {
      const p = await this.producerConnectPromise.catch(() => null);
      this.producerConnectPromise = null;
      if (p) {
        await p.disconnect().catch(() => {});
      }
    }
  }
}
