import { connect, type ConfirmChannel, type ConsumeMessage } from "amqplib";

export const QUEUES = {
  commands: "rewind.commands",
  jobs: "rewind.jobs",
  results: "rewind.results",
  dead: "rewind.jobs.dead",
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

const DEAD_LETTER_EXCHANGE = "rewind.dlx";
const JOB_DELIVERY_LIMIT = 3;

/**
 * - `ack`: done with the message.
 * - `retry`: deliver it again, up to the queue's delivery limit.
 * - `return`: deliver it again, without counting that as a failure.
 * - `reject`: never deliver it again. A job becomes a dead letter.
 */
export type Decision = "ack" | "retry" | "return" | "reject";

export interface Consumer {
  /** Takes no more messages. Resolves when RabbitMQ knows the end of those being handled. */
  stop(): Promise<void>;
}

export interface Queue {
  /** Resolves once RabbitMQ has confirmed that it stored the message. */
  publish(queue: QueueName, body: object): Promise<void>;
  /** `prefetch` limits how many messages are handled at once. */
  consume(
    queue: QueueName,
    prefetch: number,
    handler: (body: unknown) => Promise<Decision>,
  ): Promise<Consumer>;
  /** Messages waiting for a consumer. Leaves out those being handled. */
  waiting(queue: QueueName): Promise<number>;
  /** Rejects when the connection breaks or a handler throws. Never resolves. */
  readonly failed: Promise<never>;
  close(): Promise<void>;
}

/** Connects and declares the queues, which any process may do first. */
export async function connectQueue(url: string): Promise<Queue> {
  const connection = await connect(url, { timeout: 10_000 });
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {}); // Callers may not be waiting for it yet.

  const onClose = () => fail(new Error("The RabbitMQ channel closed"));
  const openChannel = async (): Promise<ConfirmChannel> => {
    const channel = await connection.createConfirmChannel();
    channel.on("error", fail);
    channel.on("close", onClose);
    return channel;
  };
  connection.on("error", fail);
  connection.on("close", () => fail(new Error("The RabbitMQ connection closed")));

  const main = await openChannel();
  await declare(main);

  return {
    failed,
    publish: (queue, body) =>
      new Promise((resolve, reject) => {
        failed.catch(reject); // A confirm never arrives on a broken connection.
        main.sendToQueue(
          queue,
          Buffer.from(JSON.stringify(body)),
          { persistent: true, contentType: "application/json" },
          (error) => (error ? reject(error) : resolve()),
        );
      }),

    async consume(queue, prefetch, handler) {
      const channel = await openChannel();
      await channel.prefetch(prefetch);
      const handleOne = async (message: ConsumeMessage) => {
        const decision = await handler(parse(message.content));
        if (decision === "ack") channel.ack(message);
        // "nack" does not since RabbitMQ 4.3. "npm run handback:verify" checks this.
        else if (decision === "return") channel.nack(message, false, true);
        // "reject" counts towards the delivery limit in every RabbitMQ version.
        else channel.reject(message, decision === "retry");
      };
      const handling = new Set<Promise<void>>();
      const { consumerTag } = await channel.consume(queue, (message) => {
        if (!message) return fail(new Error(`RabbitMQ stopped delivering ${queue}`));
        const handled = handleOne(message)
          .catch(fail)
          .finally(() => handling.delete(handled));
        handling.add(handled);
      });
      return {
        async stop() {
          await channel.cancel(consumerTag); // Nothing is delivered after the answer.
          await Promise.all(handling);
          // Closing only the connection can overtake the last answer. The job
          // would then be delivered again, and that would count as a failure.
          channel.off("close", onClose);
          await channel.close();
        },
      };
    },

    waiting: async (queue) => (await main.checkQueue(queue)).messageCount,

    async close() {
      await connection.close().catch(() => {});
    },
  };
}

/** Handlers validate what they get, so text that is not JSON becomes undefined. */
function parse(content: Buffer): unknown {
  try {
    return JSON.parse(content.toString());
  } catch {
    return undefined;
  }
}

async function declare(channel: ConfirmChannel): Promise<void> {
  const quorum = { "x-queue-type": "quorum" };
  const unlimited = { ...quorum, "x-delivery-limit": -1 };
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, "direct", { durable: true });
  await channel.assertQueue(QUEUES.dead, { durable: true, arguments: unlimited });
  await channel.bindQueue(QUEUES.dead, DEAD_LETTER_EXCHANGE, QUEUES.jobs);
  await channel.assertQueue(QUEUES.jobs, {
    durable: true,
    arguments: {
      ...quorum,
      "x-delivery-limit": JOB_DELIVERY_LIMIT,
      "x-dead-letter-exchange": DEAD_LETTER_EXCHANGE,
      // A dead job stays in this queue until the dead letter queue has it.
      // RabbitMQ requires "reject-publish" for this.
      "x-dead-letter-strategy": "at-least-once",
      "x-overflow": "reject-publish",
    },
  });
  // Losing a result or a command would leave a session waiting.
  await channel.assertQueue(QUEUES.results, { durable: true, arguments: unlimited });
  await channel.assertQueue(QUEUES.commands, { durable: true, arguments: unlimited });
}
