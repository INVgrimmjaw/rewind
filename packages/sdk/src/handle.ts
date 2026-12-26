import {
  parseMessage,
  type EventType,
  type Message,
  type Payload,
} from "@rewind/contracts";

/** The part of a PostgreSQL client that handlers may use. */
export interface Db {
  query<Row extends object = Record<string, unknown>>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface Context {
  /** Runs inside the transaction of the current message. */
  readonly db: Db;
  now(): Date;
  id(): string;
  /**
   * Queues an event, with `id` as its `messageId`. Queued events are sent, in
   * order, only after the handler returns and its transaction commits.
   */
  publish<T extends EventType>(type: T, event: { id: string } & Payload<T>): Promise<void>;
}

export type Handler<T extends EventType> = (
  message: Message<T>,
  ctx: Context,
) => Promise<void>;

export type Handlers = Map<EventType, Handler<EventType>>;

/** What a mode (live now, replay later) must provide to run handlers. */
export interface Runtime {
  transaction(work: (db: Db) => Promise<void>): Promise<void>;
  send(messages: readonly Message[]): Promise<void>;
  now(): Date;
  id(): string;
}

/**
 * Handles one delivery: commit the database, then publish. The caller commits
 * the Kafka offset afterwards, so a crash at any point causes a redelivery and
 * never a lost message. Handlers must therefore be safe to run twice.
 */
export async function handle(
  value: unknown,
  handlers: Handlers,
  runtime: Runtime,
): Promise<void> {
  const message = parseMessage(value);
  const handler = handlers.get(message.type);
  if (!handler) return;

  const outbox: Message[] = [];
  await runtime.transaction((db) =>
    handler(message, {
      db,
      now: () => runtime.now(),
      id: () => runtime.id(),
      publish: async (type, { id, ...payload }) => {
        outbox.push(
          parseMessage({
            messageId: id,
            type,
            occurredAt: runtime.now().toISOString(),
            causationId: message.messageId,
            payload,
          }),
        );
      },
    }),
  );
  if (outbox.length > 0) await runtime.send(outbox);
}
