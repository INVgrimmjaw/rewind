import {
  entitiesOf,
  parseCapturedDelivery,
  parseMessage,
  type CapturedDelivery,
  type EventType,
  type Message,
  type Payload,
} from "@rewind/contracts";
import { handle, type Handlers, type Transaction } from "./handle.js";

/**
 * Replacement values for sensitive payload fields, by event type. Replacements
 * must be valid for the field, so that recordings can still be replayed.
 */
export type Redactions = { [T in EventType]?: Partial<Payload<T>> };

export interface LiveRuntime {
  service: string;
  redact: Redactions;
  transaction: Transaction;
  /** Rises with every call, across restarts too. */
  nextSeq(): Promise<number>;
  capture(delivery: CapturedDelivery): Promise<void>;
  send(messages: readonly Message[]): Promise<void>;
  now(): Date;
  randomId(): string;
}

/**
 * Handles one Kafka record: capture the delivery, commit the database, then
 * publish. The caller commits the Kafka offset afterwards, so a crash at any
 * point causes a redelivery and never a lost message. Handlers must therefore
 * be safe to run twice.
 */
export async function receive(
  record: { value: unknown; source: CapturedDelivery["source"] },
  handlers: Handlers,
  runtime: LiveRuntime,
): Promise<void> {
  const { occurredAt: _, ...message } = parseMessage(record.value);
  const handler = handlers.get(message.type);
  if (!handler) return;

  const receivedAt = runtime.now();
  const payload = { ...message.payload, ...runtime.redact[message.type] };
  await runtime.capture(
    parseCapturedDelivery({
      schemaVersion: 1,
      deliveryId: runtime.randomId(),
      service: runtime.service,
      seq: await runtime.nextSeq(),
      receivedAt: receivedAt.toISOString(),
      source: record.source,
      ...message,
      // From the redacted payload, so that a redacted ID does not leak here.
      entities: entitiesOf(payload),
      payload,
    }),
  );

  const events = await handle(message, handler, {
    transaction: runtime.transaction,
    receivedAt,
    createId: () => runtime.randomId(),
  });
  if (events.length > 0) await runtime.send(events);
}
