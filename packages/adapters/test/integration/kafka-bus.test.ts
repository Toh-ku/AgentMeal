import crypto from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_AGENTMEAL_TOPICS,
  KafkaEventBus,
} from "../../src/kafka/index.js";

const KAFKA_BROKERS = (process.env.KAFKA_BROKERS ?? "localhost:9094")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number = 25_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for Kafka assertion`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("KafkaEventBus integration (KRaft)", () => {
  const bus = new KafkaEventBus({
    brokers: KAFKA_BROKERS,
    clientId: `agentmeal-test-${crypto.randomUUID().slice(0, 8)}`,
    retryBaseDelayMs: 40,
    retryMaxDelayMs: 200,
  });

  afterAll(async () => {
    await bus.close();
  }, 20_000);

  it("checks cluster health and ensures standard topics exist", async () => {
    expect(await bus.checkHealth()).toBe(true);
    await bus.ensureTopics(DEFAULT_AGENTMEAL_TOPICS);
  }, 30_000);

  it("preserves strict per-key partition ordering", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const topic = `test.ordering.${suffix}`;
    await bus.ensureTopics([{ topic, numPartitions: 3, replicationFactor: 1 }]);

    const receivedByKey = new Map<string, Array<{ seq: number; partition: number }>>();
    const sub = await bus.subscribe<{ seq: number }>({
      topic,
      groupId: `cg-ordering-${suffix}`,
      handler: async (msg) => {
        const list = receivedByKey.get(msg.key) ?? [];
        list.push({ seq: msg.value.seq, partition: msg.partition });
        receivedByKey.set(msg.key, list);
      },
    });

    try {
      for (let seq = 1; seq <= 20; seq += 1) {
        await bus.publish(topic, "entity-A", { seq });
      }
      for (let seq = 1; seq <= 10; seq += 1) {
        await bus.publish(topic, "entity-B", { seq });
      }

      await waitUntil(
        () =>
          (receivedByKey.get("entity-A")?.length ?? 0) === 20 &&
          (receivedByKey.get("entity-B")?.length ?? 0) === 10,
      );

      const listA = receivedByKey.get("entity-A")!;
      expect(new Set(listA.map((x) => x.partition)).size).toBe(1);
      expect(listA.map((x) => x.seq)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );

      const listB = receivedByKey.get("entity-B")!;
      expect(new Set(listB.map((x) => x.partition)).size).toBe(1);
      expect(listB.map((x) => x.seq)).toEqual(
        Array.from({ length: 10 }, (_, i) => i + 1),
      );
    } finally {
      await sub.stop();
    }
  }, 40_000);

  it("distributes partitions across multiple consumers in the same Consumer Group without duplication", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const topic = `test.cg.${suffix}`;
    const groupId = `cg-dist-${suffix}`;
    await bus.ensureTopics([{ topic, numPartitions: 3, replicationFactor: 1 }]);

    const bus2 = new KafkaEventBus({
      brokers: KAFKA_BROKERS,
      clientId: `agentmeal-test-2-${suffix}`,
    });

    const c1Msgs: string[] = [];
    const c2Msgs: string[] = [];

    const [sub1, sub2] = await Promise.all([
      bus.subscribe<{ id: string }>({
        topic,
        groupId,
        handler: async (msg) => {
          c1Msgs.push(msg.value.id);
        },
      }),
      bus2.subscribe<{ id: string }>({
        topic,
        groupId,
        handler: async (msg) => {
          c2Msgs.push(msg.value.id);
        },
      }),
    ]);

    try {
      const total = 30;
      for (let i = 0; i < total; i += 1) {
        await bus.publish(topic, `key-${i}`, { id: `msg-${i}` });
      }

      await waitUntil(() => c1Msgs.length + c2Msgs.length >= total);

      const combined = [...c1Msgs, ...c2Msgs];
      expect(combined).toHaveLength(total);
      expect(new Set(combined).size).toBe(total);
      expect(c1Msgs.length).toBeGreaterThan(0);
      expect(c2Msgs.length).toBeGreaterThan(0);
    } finally {
      await sub1.stop();
      await sub2.stop();
      await bus2.close();
    }
  }, 45_000);

  it("forwards message to .dlq topic with error metadata headers after maxRetries exhaustion", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const topic = `test.jobs.${suffix}`;
    const dlqTopic = `test.jobs.dlq.${suffix}`;
    await bus.ensureTopics([
      { topic, numPartitions: 3, replicationFactor: 1 },
      { topic: dlqTopic, numPartitions: 3, replicationFactor: 1 },
    ]);

    let attempts = 0;
    const dlqMessages: Array<{
      key: string;
      value: { jobId: string };
      headers: Record<string, string>;
    }> = [];

    const dlqSub = await bus.subscribe<{ jobId: string }>({
      topic: dlqTopic,
      groupId: `cg-dlq-${suffix}`,
      handler: async (msg) => {
        dlqMessages.push({
          key: msg.key,
          value: msg.value,
          headers: msg.headers,
        });
      },
    });

    const mainSub = await bus.subscribe<{ jobId: string }>({
      topic,
      groupId: `cg-main-${suffix}`,
      dlqTopic,
      maxRetries: 2,
      handler: async () => {
        attempts += 1;
        throw new Error("simulated downstream failure");
      },
    });

    try {
      await bus.publish(
        topic,
        "job-poison-1",
        { jobId: "job-poison-1" },
        { "x-trace-id": "trace-123" },
      );

      await waitUntil(() => dlqMessages.length === 1);

      expect(attempts).toBe(3); // 1 initial + 2 retries
      const dlqMsg = dlqMessages[0]!;
      expect(dlqMsg.key).toBe("job-poison-1");
      expect(dlqMsg.value).toEqual({ jobId: "job-poison-1" });
      expect(dlqMsg.headers["x-trace-id"]).toBe("trace-123");
      expect(dlqMsg.headers["x-dlq-original-topic"]).toBe(topic);
      expect(dlqMsg.headers["x-dlq-error-message"]).toBe(
        "simulated downstream failure",
      );
      expect(dlqMsg.headers["x-dlq-retry-count"]).toBe("2");
      expect(dlqMsg.headers["x-dlq-failed-at"]).toBeTruthy();
    } finally {
      await mainSub.stop();
      await dlqSub.stop();
    }
  }, 40_000);
});
