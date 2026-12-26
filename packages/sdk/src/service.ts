import { randomUUID } from "node:crypto";
import { topicOf, type EventType } from "@rewind/contracts";
import pg from "pg";
import { handle, type Handler, type Handlers, type Runtime } from "./handle.js";
import { connectConsumer, connectProducer } from "./kafka.js";

export interface ServiceOptions {
  /** Also the Kafka consumer group. */
  name: string;
  /** Creates the service's tables. Runs at every start, so it must be repeatable. */
  schema?: string;
}

export interface Service {
  on<T extends EventType>(type: T, handler: Handler<T>): void;
  /**
   * Handles messages one at a time until something fails, then rejects. A
   * failed message is never skipped: its offset stays uncommitted, so it is
   * delivered again after a restart.
   */
  start(): Promise<void>;
}

export function createService({ name, schema }: ServiceOptions): Service {
  const handlers: Handlers = new Map();
  return {
    on(type, handler) {
      if (handlers.has(type)) throw new Error(`${name} already handles ${type}`);
      handlers.set(type, handler as unknown as Handler<EventType>);
    },

    async start() {
      const brokers = env("KAFKA_BROKERS").split(",");
      const pool = new pg.Pool({ connectionString: env("DATABASE_URL"), max: 1 });
      if (schema) await pool.query(schema);

      const producer = connectProducer(name, brokers);
      const topics = [...new Set([...handlers.keys()].map(topicOf))];
      const consumer = await connectConsumer(name, brokers, topics);

      const runtime: Runtime = {
        transaction: (work) => transaction(pool, work),
        send: (messages) => producer.send(messages),
        now: () => new Date(),
        id: () => randomUUID(),
      };
      console.log(`${name} ready`);
      for await (const delivery of consumer.deliveries()) {
        await handle(delivery.value, handlers, runtime);
        await delivery.commit();
      }
      throw new Error(`${name} lost its Kafka stream`);
    },
  };
}

async function transaction(
  pool: pg.Pool,
  work: Parameters<Runtime["transaction"]>[0],
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await work({ query: (sql, values) => client.query(sql, values && [...values]) });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
