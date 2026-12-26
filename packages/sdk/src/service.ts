import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { topicOf, type EventType } from "@rewind/contracts";
import pg from "pg";
import type { Handler, Transaction } from "./handle.js";
import { receive, type Redactions } from "./live.js";
import { createReplayServer } from "./replay.js";

export interface ServiceOptions {
  /** Also the Kafka consumer group. Lower-case letters, digits and hyphens. */
  name: string;
  /** Creates the service's tables. Runs at every start, so it must be repeatable. */
  schema?: string;
  /** Payload values to replace before a delivery is captured. */
  redact?: Redactions;
}

export interface Service {
  on<T extends EventType>(type: T, handler: Handler<T>): void;
  /**
   * Handles messages one at a time until something fails, then rejects. A
   * failed message is never skipped: its offset stays uncommitted, so it is
   * delivered again after a restart.
   *
   * With `REWIND_MODE=replay` it does not use Kafka. It waits for captured
   * deliveries over HTTP on this machine, at `REWIND_REPLAY_PORT` or a free port.
   */
  start(): Promise<void>;
}

export function createService({ name, schema, redact = {} }: ServiceOptions): Service {
  const handlers = new Map<EventType, Handler<EventType>>();

  async function live(pool: pg.Pool): Promise<never> {
    const { connectConsumer, connectProducer } = await import("./kafka.js");
    const brokers = env("KAFKA_BROKERS").split(",");
    await pool.query("CREATE SEQUENCE IF NOT EXISTS rewind_capture_seq");
    const producer = connectProducer(name, brokers);
    const topics = [...new Set([...handlers.keys()].map(topicOf))];
    const consumer = await connectConsumer(name, brokers, topics);
    console.log(`${name} ready`);

    for await (const { value, source, commit } of consumer.deliveries()) {
      await receive({ value, source }, handlers, {
        service: name,
        redact,
        transaction: transactions(pool),
        nextSeq: async () => {
          const { rows } = await pool.query<{ seq: string }>(
            "SELECT nextval('rewind_capture_seq') AS seq",
          );
          return Number(rows[0]!.seq);
        },
        capture: (delivery) => producer.capture(delivery),
        send: (messages) => producer.send(messages),
        now: () => new Date(),
        randomId: () => randomUUID(),
      });
      await commit();
    }
    throw new Error(`${name} lost its Kafka stream`);
  }

  async function replay(pool: pg.Pool): Promise<void> {
    const server = createReplayServer(name, handlers, transactions(pool));
    server.listen(Number(process.env.REWIND_REPLAY_PORT ?? 0), "127.0.0.1");
    await once(server, "listening");
    // The replayer reads this line to find the port.
    console.log(`replay ready on port ${(server.address() as AddressInfo).port}`);
    await once(server, "close");
  }

  return {
    on(type, handler) {
      if (handlers.has(type)) throw new Error(`${name} already handles ${type}`);
      handlers.set(type, handler as unknown as Handler<EventType>);
    },

    async start() {
      const mode = process.env.REWIND_MODE ?? "live";
      if (mode !== "live" && mode !== "replay")
        throw new Error(`REWIND_MODE must be live or replay, not ${mode}`);
      const pool = new pg.Pool({ connectionString: env("DATABASE_URL"), max: 1 });
      if (schema) await pool.query(schema);
      await (mode === "replay" ? replay(pool) : live(pool));
    },
  };
}

function transactions(pool: pg.Pool): Transaction {
  return async (work) => {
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
  };
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
