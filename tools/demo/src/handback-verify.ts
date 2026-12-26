import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { connectQueue, QUEUES, type Decision, type Queue } from "@rewind/queue";
import { connect, type GetMessage } from "amqplib";
import { findFreePorts } from "./stack.js";

// Can a worker hand a job back without it counting as a failure? RabbitMQ's
// documentation says so for basic.nack since version 4.3. Scaling down relies on
// it, so this asks the real image, with the real queues. Rejecting a job is
// tried as well: if that did not kill it, the first result would mean nothing.

const IMAGE = "rabbitmq:4.4.2-alpine";
const HANDBACKS = 10; // The queue allows 3 failures.
const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout;
const failures: string[] = [];

const [port] = await findFreePorts(1);
const url = `amqp://localhost:${port}`;
const container = (
  await docker("run", "--detach", "--rm", "--publish", `127.0.0.1:${port}:5672`, IMAGE)
).trim();
try {
  const queue = await untilConnected();
  console.log(`${IMAGE}, version ${await version()}`);

  await queue.publish(QUEUES.jobs, { job: "handed back" });
  const counts: number[] = [];
  for (let i = 0; i < HANDBACKS; i++) {
    // A new connection each time, as with a new worker each time.
    counts.push(
      await withJob((message, channel) => {
        channel.nack(message, false, true);
        return Number(message.properties.headers?.["x-delivery-count"] ?? 0);
      }),
    );
  }
  check(
    `a job handed back ${HANDBACKS} times has no failures counted`,
    counts.every((count) => count === 0),
    `x-delivery-count was ${counts.join(", ")}`,
  );
  check("it is not a dead letter", (await queue.waiting(QUEUES.dead)) === 0);
  await withJob((message, channel) => channel.ack(message));
  check("it can still be done", (await queue.waiting(QUEUES.jobs)) === 0);

  // The same through the code that workers use, which stops after every job.
  await queue.publish(QUEUES.jobs, { job: "returned" });
  for (let i = 0; i < HANDBACKS; i++) await handleOne(async () => "return");
  let slowJobDone = false;
  await handleOne(async () => {
    await sleep(1000);
    slowJobDone = true;
    return "ack";
  });
  check("a worker that stops waits for the job that it is handling", slowJobDone);
  await queue.publish(QUEUES.jobs, { job: "too late" });
  await sleep(500);
  const [left, dead] = [await queue.waiting(QUEUES.jobs), await queue.waiting(QUEUES.dead)];
  const names: string[] = [];
  for (let i = 0; i < left; i++)
    await withJob((message, channel) => {
      names.push(`${message.content} failed ${message.properties.headers?.["x-delivery-count"] ?? 0}`);
      channel.ack(message);
    });
  check(
    "a stopped worker takes no more jobs, and lost none",
    left === 1 && dead === 0,
    `${left} waiting (${names.join(", ")}), ${dead} dead`,
  );

  await queue.publish(QUEUES.jobs, { job: "rejected" });
  let rejections = 0;
  while (rejections < HANDBACKS && (await queue.waiting(QUEUES.dead)) === 0) {
    await withJob((message, channel) => channel.reject(message, true));
    rejections++;
    await sleep(500); // Dead letters move after the rejection is confirmed.
  }
  check("a job rejected 4 times is a dead letter", rejections === 4, `after ${rejections}`);
  await queue.close();
} finally {
  await docker("rm", "--force", container);
}
console.log(failures.length === 0 ? "\nPASS" : `\nFAIL: ${failures.join("; ")}`);
process.exitCode = failures.length === 0 ? 0 : 1;

type Channel = Awaited<ReturnType<Awaited<ReturnType<typeof connect>>["createChannel"]>>;

/** Consumes until the first job arrives, then stops while it is being handled. */
async function handleOne(handler: () => Promise<Decision>): Promise<void> {
  const worker = await connectQueue(url);
  let arrived!: () => void;
  const arrival = new Promise<void>((resolve) => (arrived = resolve));
  const consumer = await worker.consume(QUEUES.jobs, 1, async () => {
    arrived();
    return handler();
  });
  await Promise.race([arrival, sleep(10_000).then(() => Promise.reject(new Error("No job")))]);
  await consumer.stop();
  await worker.close();
}

/** Takes the only job, does something with it, and disconnects cleanly. */
async function withJob<T>(work: (message: GetMessage, channel: Channel) => T): Promise<T> {
  const connection = await connect(url);
  try {
    const channel = await connection.createChannel();
    for (let tries = 0; tries < 50; tries++) {
      const message = await channel.get(QUEUES.jobs);
      if (message) {
        const result = work(message, channel);
        await channel.close(); // Sends everything before it closes.
        return result;
      }
      await sleep(100);
    }
    throw new Error("The job is gone");
  } finally {
    await connection.close();
  }
}

async function untilConnected(): Promise<Queue> {
  for (let seconds = 0; ; seconds++) {
    try {
      return await connectQueue(url);
    } catch (error) {
      if (seconds === 90) throw error;
      await sleep(1000);
    }
  }
}

async function version(): Promise<string> {
  const connection = await connect(url);
  const { version } = connection.connection.serverProperties as { version: string };
  await connection.close();
  return version;
}

function check(what: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail && `: ${detail}`}`);
  if (!ok) failures.push(what);
}
