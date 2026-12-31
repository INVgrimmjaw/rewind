import { connectQueue, QUEUES, type Decision, type Queue } from "@rewind/queue";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startRabbitmq, urls, type Running } from "./containers.js";

let rabbitmq: Running;
let queue: Queue;
beforeAll(async () => void (rabbitmq = await startRabbitmq()));
afterAll(() => rabbitmq?.container.stop());
beforeEach(async () => void (queue = await connectQueue(urls.rabbitmq(rabbitmq))));
afterEach(async () => {
  await queue.close();
  for (const name of Object.values(QUEUES))
    await rabbitmq.container.exec(["rabbitmqctl", "purge_queue", name]);
});

/** Answers every delivery with the next decision, and "ack" after the last. */
async function answer(name: (typeof QUEUES)[keyof typeof QUEUES], decisions: Decision[] = []) {
  const received: unknown[] = [];
  await queue.consume(name, 1, async (body) => {
    received.push(body);
    return decisions.shift() ?? "ack";
  });
  return received;
}

describe("RabbitMQ", () => {
  it("delivers messages in the order in which they were published", async () => {
    const sent = Array.from({ length: 50 }, (_, number) => ({ number }));
    for (const body of sent) await queue.publish(QUEUES.results, body);
    const received = await answer(QUEUES.results);
    await vi.waitFor(() => expect(received).toEqual(sent));
  });

  it("gives a worker one job at a time, and the next one to another worker", async () => {
    await queue.publish(QUEUES.jobs, { job: 1 });
    await queue.publish(QUEUES.jobs, { job: 2 });
    const [first, second]: [unknown[], unknown[]] = [[], []];
    let finish!: () => void;
    const working = new Promise<void>((resolve) => (finish = resolve));
    await queue.consume(QUEUES.jobs, 1, async (body) => {
      first.push(body);
      await working;
      return "ack";
    });
    await vi.waitFor(() => expect(first).toEqual([{ job: 1 }]));
    expect(await queue.waiting(QUEUES.jobs)).toBe(1);
    await queue.consume(QUEUES.jobs, 1, async (body) => (second.push(body), "ack"));
    await vi.waitFor(() => expect(second).toEqual([{ job: 2 }]));
    expect(first).toHaveLength(1);
    finish();
  });

  it("tries a failing job 4 times, then keeps it as a dead letter", async () => {
    await queue.publish(QUEUES.jobs, { job: "fails" });
    const received = await answer(QUEUES.jobs, Array(10).fill("retry"));
    await vi.waitFor(async () => expect(await queue.waiting(QUEUES.dead)).toBe(1), 10_000);
    expect(received).toHaveLength(4);
    expect(await answer(QUEUES.dead)).toBeDefined();
  });

  it("does not count a job that was handed back as failed", async () => {
    await queue.publish(QUEUES.jobs, { job: "healthy" });
    const received = await answer(QUEUES.jobs, Array(10).fill("return"));
    await vi.waitFor(() => expect(received).toHaveLength(11));
    expect(await queue.waiting(QUEUES.dead)).toBe(0);
  });

  it("makes a rejected job a dead letter at once", async () => {
    await queue.publish(QUEUES.jobs, { job: "invalid" });
    const received = await answer(QUEUES.jobs, ["reject"]);
    await vi.waitFor(async () => expect(await queue.waiting(QUEUES.dead)).toBe(1), 10_000);
    expect(received).toHaveLength(1);
  });

  it("gives the job of a worker that died to another one", async () => {
    const dying = await connectQueue(urls.rabbitmq(rabbitmq));
    await queue.publish(QUEUES.jobs, { job: "survives" });
    const taken = new Promise<void>((resolve) => {
      void dying.consume(QUEUES.jobs, 1, () => (resolve(), new Promise(() => {})));
    });
    await taken;
    await dying.close();
    const received = await answer(QUEUES.jobs);
    await vi.waitFor(() => expect(received).toEqual([{ job: "survives" }]));
  });

  it("reports a broken connection", async () => {
    const failed = expect(queue.failed).rejects.toThrow();
    await rabbitmq.container.exec(["rabbitmqctl", "close_all_connections", "test"]);
    await failed;
  });
});
