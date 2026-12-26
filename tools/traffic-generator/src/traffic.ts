import { parseMessage, type EventType, type Message, type Payload } from "@rewind/contracts";
import type { Plan } from "./plan.js";

export interface TrafficOptions {
  send(messages: readonly Message[]): Promise<void>;
  /** Resolves once `stock.added` has been seen for each of these restocks. */
  restocksApplied(messageIds: readonly string[]): Promise<void>;
}

/** Sends the restocks, waits until inventory has applied them, then sends the orders. */
export async function sendTraffic(
  plan: Plan,
  { send, restocksApplied }: TrafficOptions,
): Promise<void> {
  await send(plan.restocks.map(({ messageId, ...p }) => event("inventory.restocked", messageId, p)));
  await restocksApplied(plan.restocks.map((restock) => restock.messageId));
  await send(plan.orders.map(({ messageId, ...p }) => event("order.requested", messageId, p)));
}

function event<T extends EventType>(type: T, messageId: string, payload: Payload<T>): Message {
  return parseMessage({
    messageId,
    type,
    occurredAt: new Date().toISOString(),
    causationId: null,
    payload,
  });
}
