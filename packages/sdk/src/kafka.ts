import { randomUUID } from "node:crypto";
import {
  Admin,
  Consumer,
  Producer,
  stringDeserializers,
  stringSerializers,
} from "@platformatic/kafka";
import {
  CAPTURE_TOPIC,
  keyOf,
  topicOf,
  type CapturedDelivery,
  type Message,
  type Topic,
} from "@rewind/contracts";

// The only file that knows which Kafka client is used.

/**
 * How often, once a second, to repeat a request after an error that Kafka calls
 * temporary. A broker that restarts, or loses its leadership for a moment, needs
 * about 10 seconds. With the default of 3 a service would stop because of it.
 */
const retries = 30;

export interface Delivery {
  source: { topic: string; partition: number; offset: number };
  /** Parsed JSON, not yet validated. */
  value: unknown;
  commit(): Promise<void>;
}

export function connectProducer(clientId: string, brokers: string[]) {
  const producer = new Producer({
    clientId,
    bootstrapBrokers: brokers,
    serializers: stringSerializers,
    // Stops the client's own retries from creating duplicate records.
    idempotent: true,
    retries,
    acks: -1,
    autocreateTopics: false,
  });
  return {
    async send(messages: readonly Message[]): Promise<void> {
      await producer.send({
        messages: messages.map((message) => ({
          topic: topicOf(message.type),
          key: keyOf(message),
          value: JSON.stringify(message),
        })),
      });
    },
    /** All of a service's captures share a key, so they stay in order. */
    async capture(delivery: CapturedDelivery): Promise<void> {
      await producer.send({
        messages: [
          { topic: CAPTURE_TOPIC, key: delivery.service, value: JSON.stringify(delivery) },
        ],
      });
    },
    close: () => producer.close(),
  };
}

/** Reads from the group's committed offset, or from the start if it has none. */
export async function connectConsumer(
  groupId: string,
  brokers: string[],
  topics: Topic[],
) {
  const consumer = new Consumer({
    groupId,
    clientId: groupId,
    bootstrapBrokers: brokers,
    retries,
    deserializers: stringDeserializers,
  });
  const stream = await consumer.consume({
    topics,
    autocommit: false,
    mode: "committed",
    fallbackMode: "earliest",
  });
  return {
    async *deliveries(): AsyncGenerator<Delivery> {
      for await (const record of stream) {
        yield {
          source: {
            topic: record.topic,
            partition: record.partition,
            offset: Number(record.offset),
          },
          value: JSON.parse(record.value),
          commit: async () => {
            await record.commit();
          },
        };
      }
    },
    close: () => consumer.close(true),
  };
}

/** Reads a single-partition topic from its start to where it ends now. */
export async function* readTopic(brokers: string[], topic: string): AsyncGenerator<unknown> {
  const admin = new Admin({ clientId: "rewind-reader", bootstrapBrokers: brokers });
  let end: bigint;
  try {
    const [listed] = await admin.listOffsets({
      topics: [{ name: topic, partitions: [{ partitionIndex: 0, timestamp: -1n }] }],
    });
    end = listed!.partitions[0]!.offset;
  } finally {
    await admin.close();
  }
  if (end === 0n) return;

  const consumer = new Consumer({
    groupId: `rewind-reader-${randomUUID()}`,
    clientId: "rewind-reader",
    bootstrapBrokers: brokers,
    deserializers: stringDeserializers,
  });
  try {
    const stream = await consumer.consume({ topics: [topic], autocommit: false, mode: "earliest" });
    for await (const record of stream) {
      if (record.offset < end) yield JSON.parse(record.value);
      if (record.offset >= end - 1n) return;
    }
    throw new Error(`Lost the Kafka stream while reading ${topic}`);
  } finally {
    await consumer.close(true);
  }
}

export function connectAdmin(brokers: string[]) {
  const admin = new Admin({ clientId: "rewind-admin", bootstrapBrokers: brokers, retries });
  return {
    /** One partition each, so every topic has a single, repeatable order. */
    async createTopics(topics: readonly string[]): Promise<void> {
      await admin.createTopics({ topics: [...topics], partitions: 1, replicas: 1 });
    },

    /**
     * True when every group has committed everything in its topics. Committed
     * offsets are read before end offsets, so a message that arrives in
     * between makes this false rather than being missed.
     */
    async isIdle(groups: Record<string, readonly Topic[]>): Promise<boolean> {
      const committed = new Map<string, bigint>();
      for (const group of await admin.listConsumerGroupOffsets({ groups: Object.keys(groups) }))
        for (const topic of group.topics)
          for (const partition of topic.partitions)
            committed.set(`${group.groupId} ${topic.name}`, partition.committedOffset);

      const ends = new Map<string, bigint>();
      const topics = [...new Set(Object.values(groups).flat())];
      const listed = await admin.listOffsets({
        topics: topics.map((name) => ({
          name,
          partitions: [{ partitionIndex: 0, timestamp: -1n }],
        })),
      });
      for (const topic of listed)
        for (const partition of topic.partitions) ends.set(topic.name, partition.offset);

      return Object.entries(groups).every(([group, names]) =>
        names.every((name) => {
          const end = ends.get(name) ?? 0n;
          // A group that never read an empty topic has offset -1.
          return end === 0n || committed.get(`${group} ${name}`) === end;
        }),
      );
    },
    close: () => admin.close(),
  };
}
