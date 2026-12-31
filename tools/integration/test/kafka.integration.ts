import { randomUUID } from "node:crypto";
import {
  CAPTURE_TOPIC,
  parseCapturedDelivery,
  TOPICS,
  type CapturedDelivery,
  type Message,
} from "@rewind/contracts";
import { record } from "@rewind/recorder";
import { ObjectStorage, readRecording } from "@rewind/recordings";
import { connectAdmin, connectConsumer, connectProducer, readTopic } from "@rewind/sdk/kafka";
import { Store } from "@rewind/store";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createBucket,
  startKafka,
  startPostgres,
  startStorage,
  urls,
  type Running,
} from "./containers.js";

const started: Running[] = [];
let brokers: string[];
let postgres: Running;
let storage: Running;
const closers: (() => unknown)[] = [];

beforeAll(async () => {
  const [kafka, ...others] = await Promise.all([startKafka(), startPostgres(), startStorage()]);
  [postgres, storage] = others;
  started.push(kafka, ...others);
  brokers = [`localhost:${kafka.port}`];
  const admin = connectAdmin(brokers);
  await admin.createTopics([...TOPICS, CAPTURE_TOPIC]);
  await admin.close();
});
afterAll(async () => {
  await Promise.allSettled(closers.reverse().map((close) => close()));
  await Promise.all(started.map(({ container }) => container.stop()));
});

const payment = (messageId: string): Message<"payment.completed"> => ({
  messageId,
  type: "payment.completed",
  occurredAt: "2026-12-31T00:00:00.000Z",
  causationId: null,
  payload: { orderId: "42", sku: "A", amount: 499 },
});
const capture = (seq: number, service: string): CapturedDelivery =>
  parseCapturedDelivery({
    schemaVersion: 1,
    deliveryId: randomUUID(),
    service,
    seq,
    receivedAt: new Date(Date.UTC(2026, 11, 31, 0, 0, seq)).toISOString(),
    source: { topic: "shop.payments", partition: 0, offset: seq },
    type: "payment.completed",
    messageId: `pay_${seq}`,
    causationId: null,
    entities: ["order:42", "sku:A"],
    payload: { orderId: "42", sku: "A", amount: 499 },
  });

describe("Kafka", () => {
  it("delivers a duplicate twice, and continues after the last commit", async () => {
    const producer = connectProducer("test", brokers);
    closers.push(() => producer.close());
    const ids = ["pay_1", "pay_2", "pay_2", "pay_3"];
    await producer.send(ids.map(payment));

    /** Reads as one service does. Commits the first `commits` of `count` messages. */
    const read = async (count: number, commits: number) => {
      const consumer = await connectConsumer("payments-test", brokers, ["shop.payments"]);
      const seen: string[] = [];
      for await (const { value, commit } of consumer.deliveries()) {
        seen.push((value as Message).messageId);
        if (seen.length <= commits) await commit();
        if (seen.length === count) break;
      }
      await consumer.close();
      return seen;
    };
    expect(await read(4, 2)).toEqual(ids);
    // As after a crash: what was not committed is delivered again.
    expect(await read(2, 2)).toEqual(["pay_2", "pay_3"]);

    const admin = connectAdmin(brokers);
    closers.push(() => admin.close());
    await vi.waitFor(async () =>
      expect(await admin.isIdle({ "payments-test": ["shop.payments"] })).toBe(true),
    );
    await producer.send([payment("pay_4")]);
    expect(await admin.isIdle({ "payments-test": ["shop.payments"] })).toBe(false);
  });

  it("records what a service received, in a bucket and in the index", async () => {
    const producer = connectProducer("capture-test", brokers);
    closers.push(() => producer.close());
    const inventory = [1, 2, 5, 6].map((seq) => capture(seq, "inventory"));
    // Two services write to one topic at the same time.
    for (const delivery of inventory) {
      await producer.capture(delivery);
      await producer.capture(capture(delivery.seq, "orders"));
    }
    const captured: unknown[] = [];
    for await (const value of readTopic(brokers, CAPTURE_TOPIC)) captured.push(value);
    expect(captured).toHaveLength(8);

    await createBucket(storage, "recordings");
    const bucket = new ObjectStorage(urls.storage(storage), "recordings");
    const recording = await record({
      service: "inventory",
      brokers,
      databaseUrl: urls.postgres(postgres),
      storage: bucket,
    });
    expect(recording).toMatchObject({ service: "inventory", messageCount: 4, firstSeq: 1, lastSeq: 6 });
    expect(recording.uri).toMatch(/^gs:\/\/recordings\/rec_.*\.ndjson\.gz$/);
    expect(await readRecording(bucket, recording.uri)).toEqual(inventory);

    const store = await Store.connect(urls.postgres(postgres));
    closers.push(() => store.close());
    expect(await store.recordings()).toEqual([recording]);
  });
});
