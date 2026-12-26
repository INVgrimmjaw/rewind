import { z } from "zod";

export * from "./shrink.js";

const id = z.string().min(1);
const quantity = z.int().positive();
/** Money in the smallest currency unit. */
const amount = z.int().positive();
const timestamp = z.iso.datetime();
/** Stock after the change. Negative values are allowed: they are the bug. */
const levels = { onHand: z.int(), reserved: z.int() };

const orderLine = { orderId: id, sku: id, qty: quantity, amount };

const payloads = {
  "order.requested": z.strictObject(orderLine),
  "order.placed": z.strictObject(orderLine),
  "inventory.restocked": z.strictObject({ sku: id, qty: quantity }),
  "stock.added": z.strictObject({ sku: id, qty: quantity, ...levels }),
  "stock.reserved": z.strictObject({ ...orderLine, ...levels }),
  "stock.rejected": z.strictObject({ orderId: id, sku: id, qty: quantity, ...levels }),
  "stock.committed": z.strictObject({ orderId: id, sku: id, qty: quantity, ...levels }),
  "payment.completed": z.strictObject({ orderId: id, sku: id, amount }),
};

export type EventType = keyof typeof payloads;
export type Payload<T extends EventType> = z.infer<(typeof payloads)[T]>;

export type Topic = "shop.orders" | "shop.payments" | "shop.inventory";

const topics: Record<EventType, Topic> = {
  "order.requested": "shop.orders",
  "order.placed": "shop.orders",
  "inventory.restocked": "shop.inventory",
  "stock.added": "shop.inventory",
  "stock.reserved": "shop.inventory",
  "stock.rejected": "shop.inventory",
  "stock.committed": "shop.inventory",
  "payment.completed": "shop.payments",
};

/** Where services copy each delivery that they handle. */
export const CAPTURE_TOPIC = "rewind.capture";

/** The shop's business topics. */
export const TOPICS: readonly Topic[] = [...new Set(Object.values(topics))];
export const topicOf = (type: EventType): Topic => topics[type];

/** One event as it travels through Kafka. */
export type Message<T extends EventType = EventType> = {
  [K in T]: {
    messageId: string;
    type: K;
    occurredAt: string;
    /** The `messageId` of the message that led to this one, if any. */
    causationId: string | null;
    payload: Payload<K>;
  };
}[T];

export const EVENT_TYPES = Object.keys(payloads) as [EventType, ...EventType[]];
const eventType = z.enum(EVENT_TYPES);

const envelope = z.strictObject({
  messageId: id,
  type: eventType,
  occurredAt: timestamp,
  causationId: id.nullable(),
  payload: z.unknown(),
});

/** Validates an unknown value. Throws a `ZodError` if it is not a valid message. */
export function parseMessage(value: unknown): Message {
  const message = envelope.parse(value);
  return {
    ...message,
    payload: payloads[message.type].parse(message.payload),
  } as Message;
}

/** The Kafka record key: `sku` for stock events, `orderId` for the rest. */
export function keyOf(message: Message): string {
  return topicOf(message.type) === "shop.inventory" || !("orderId" in message.payload)
    ? message.payload.sku
    : message.payload.orderId;
}

/** One delivery received by one service, as stored in a recording. */
export type CapturedDelivery<T extends EventType = EventType> = {
  [K in T]: {
    schemaVersion: 1;
    /** Unique per delivery. Redeliveries of a message share only its `messageId`. */
    deliveryId: string;
    service: string;
    /** The order in which the service handled its deliveries. May have gaps. */
    seq: number;
    receivedAt: string;
    source: { topic: string; partition: number; offset: number };
    type: K;
    messageId: string;
    causationId: string | null;
    entities: string[];
    payload: Payload<K>;
  };
}[T];

const captured = z.strictObject({
  schemaVersion: z.literal(1),
  deliveryId: z.uuid(),
  // Also used to locate the service's files, so nothing path-like is allowed.
  service: z.string().regex(/^[a-z][a-z0-9-]*$/),
  seq: z.int().nonnegative(),
  receivedAt: timestamp,
  source: z.strictObject({
    topic: id,
    partition: z.int().nonnegative(),
    offset: z.int().nonnegative(),
  }),
  type: eventType,
  messageId: id,
  causationId: id.nullable(),
  entities: z.array(id),
  payload: z.unknown(),
});

/** Validates an unknown value. Throws a `ZodError` if it is not a valid capture. */
export function parseCapturedDelivery(value: unknown): CapturedDelivery {
  const delivery = captured.parse(value);
  return {
    ...delivery,
    payload: payloads[delivery.type].parse(delivery.payload),
  } as CapturedDelivery;
}

/** The things a message is about, such as `order:42` and `sku:A`. */
export function entitiesOf(payload: Payload<EventType>): string[] {
  const entities = [`sku:${payload.sku}`];
  if ("orderId" in payload) entities.unshift(`order:${payload.orderId}`);
  return entities;
}
