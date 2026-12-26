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
  /** When this delivery was received. The same in live and replay mode. */
  now(): Date;
  /** A new unique ID. In replay mode, the same delivery always gets the same IDs. */
  id(): string;
  /**
   * Queues an event, with `id` as its `messageId`. Queued events are sent, in
   * order, only after the handler returns and its transaction commits.
   */
  publish<T extends EventType>(type: T, event: { id: string } & Payload<T>): Promise<void>;
}

/**
 * What a handler sees of a message. `occurredAt` is left out because captures
 * do not store it, so a handler that used it could not be replayed.
 */
export type ReceivedMessage<T extends EventType = EventType> = {
  [K in T]: Omit<Message<K>, "occurredAt">;
}[T];

export type Handler<T extends EventType> = (
  message: ReceivedMessage<T>,
  ctx: Context,
) => Promise<void>;

export type Handlers = ReadonlyMap<EventType, Handler<EventType>>;

export type Transaction = (work: (db: Db) => Promise<void>) => Promise<void>;

export interface HandleOptions {
  transaction: Transaction;
  receivedAt: Date;
  createId(): string;
}

/**
 * Runs the handler inside a transaction and returns the events to publish once
 * it has committed. Live and replay mode both go through here.
 */
export async function handle(
  message: ReceivedMessage,
  handler: Handler<EventType>,
  { transaction, receivedAt, createId }: HandleOptions,
): Promise<Message[]> {
  const outbox: Message[] = [];
  await transaction((db) =>
    handler(message, {
      db,
      now: () => new Date(receivedAt),
      id: createId,
      publish: async (type, { id, ...payload }) => {
        outbox.push(
          parseMessage({
            messageId: id,
            type,
            occurredAt: receivedAt.toISOString(),
            causationId: message.messageId,
            payload,
          }),
        );
      },
    }),
  );
  return outbox;
}
