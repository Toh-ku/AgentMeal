import { beforeEach, describe, expect, it, vi } from "vitest";

const adminMock = {
  connect: vi.fn(),
  disconnect: vi.fn(),
  listTopics: vi.fn(),
  createTopics: vi.fn(),
  fetchTopicMetadata: vi.fn(),
  fetchTopicOffsets: vi.fn(),
  describeCluster: vi.fn(),
};

type CrashListener = (event: {
  payload: { error: Error; groupId: string; restart: boolean };
}) => void;
type JoinListener = () => void;

let crashListeners: CrashListener[] = [];
let joinListeners: JoinListener[] = [];

const consumerMock = {
  connect: vi.fn(),
  disconnect: vi.fn(),
  stop: vi.fn(),
  subscribe: vi.fn(),
  run: vi.fn(),
  commitOffsets: vi.fn(),
  events: {
    GROUP_JOIN: "consumer.group_join",
    CRASH: "consumer.crash",
  },
  on: vi.fn((eventName: string, listener: CrashListener | JoinListener) => {
    if (eventName === "consumer.crash") {
      crashListeners.push(listener as CrashListener);
      return () => {
        crashListeners = crashListeners.filter((l) => l !== listener);
      };
    }
    if (eventName === "consumer.group_join") {
      joinListeners.push(listener as JoinListener);
      return () => {
        joinListeners = joinListeners.filter((l) => l !== listener);
      };
    }
    return () => {};
  }),
};

const producerMock = {
  connect: vi.fn(),
  disconnect: vi.fn(),
  send: vi.fn(),
};

vi.mock("kafkajs", () => ({
  Kafka: vi.fn().mockImplementation(() => ({
    admin: () => adminMock,
    consumer: () => consumerMock,
    producer: () => producerMock,
  })),
  Partitioners: { DefaultPartitioner: vi.fn() },
  logLevel: { ERROR: 1 },
}));

import { KafkaEventBus } from "../src/kafka/kafka-event-bus.js";

describe("KafkaEventBus KRaft readiness and consumer crash recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    crashListeners = [];
    joinListeners = [];
    adminMock.connect.mockResolvedValue(undefined);
    adminMock.disconnect.mockResolvedValue(undefined);
    consumerMock.connect.mockResolvedValue(undefined);
    consumerMock.disconnect.mockResolvedValue(undefined);
    consumerMock.stop.mockResolvedValue(undefined);
    consumerMock.subscribe.mockResolvedValue(undefined);
    consumerMock.run.mockResolvedValue(undefined);
  });

  it("waits until newly created topic partitions have leaders, ISR, and host offsets", async () => {
    adminMock.listTopics.mockResolvedValue([]);
    adminMock.createTopics.mockResolvedValue(true);

    // 1st attempt: leader not elected yet; 2nd attempt: leader elected; 3rd: offsets hosted
    adminMock.fetchTopicMetadata
      .mockResolvedValueOnce({
        topics: [
          {
            name: "test.ordering",
            partitions: [
              { partitionId: 0, leader: -1, isr: [] },
              { partitionId: 1, leader: 1, isr: [1] },
              { partitionId: 2, leader: 1, isr: [1] },
            ],
          },
        ],
      })
      .mockResolvedValue({
        topics: [
          {
            name: "test.ordering",
            partitions: [
              { partitionId: 0, leader: 1, isr: [1] },
              { partitionId: 1, leader: 1, isr: [1] },
              { partitionId: 2, leader: 1, isr: [1] },
            ],
          },
        ],
      });

    adminMock.fetchTopicOffsets
      .mockRejectedValueOnce(
        new Error("This server does not host this topic-partition"),
      )
      .mockResolvedValueOnce([
        { partition: 0, offset: "0", high: "0", low: "0" },
        { partition: 1, offset: "0", high: "0", low: "0" },
        { partition: 2, offset: "0", high: "0", low: "0" },
      ]);

    const bus = new KafkaEventBus({ brokers: ["localhost:9094"] });
    await bus.ensureTopics([
      { topic: "test.ordering", numPartitions: 3, replicationFactor: 1 },
    ]);

    expect(adminMock.createTopics).toHaveBeenCalledTimes(1);
    expect(adminMock.fetchTopicMetadata).toHaveBeenCalledTimes(3);
    expect(adminMock.fetchTopicOffsets).toHaveBeenCalledTimes(2);
  });

  it("ignores retriable CRASH (restart=true) during subscribe and resolves on GROUP_JOIN", async () => {
    consumerMock.run.mockImplementation(async () => {
      // Simulate KafkaJS transient metadata error with restart=true, followed by successful GROUP_JOIN
      queueMicrotask(() => {
        for (const l of [...crashListeners]) {
          l({
            payload: {
              error: new Error("This server does not host this topic-partition"),
              groupId: "cg-1",
              restart: true,
            },
          });
        }
        for (const l of [...joinListeners]) {
          l();
        }
      });
    });

    const bus = new KafkaEventBus({ brokers: ["localhost:9094"] });
    const sub = await bus.subscribe({
      topic: "test.ordering",
      groupId: "cg-1",
      handler: async () => {},
    });

    expect(consumerMock.run).toHaveBeenCalledTimes(1);
    await sub.stop();
  });

  it("rejects subscribe immediately on non-retriable CRASH (restart=false)", async () => {
    consumerMock.run.mockImplementation(async () => {
      queueMicrotask(() => {
        for (const l of [...crashListeners]) {
          l({
            payload: {
              error: new Error("Fatal authentication failure"),
              groupId: "cg-1",
              restart: false,
            },
          });
        }
      });
    });

    const bus = new KafkaEventBus({ brokers: ["localhost:9094"] });
    await expect(
      bus.subscribe({
        topic: "test.ordering",
        groupId: "cg-1",
        handler: async () => {},
      }),
    ).rejects.toThrow("Fatal authentication failure");
  });
});
