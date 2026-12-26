import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { json } from "node:stream/consumers";
import { parseCapturedDelivery, type CapturedDelivery, type Message } from "@rewind/contracts";
import { handle, type Handlers, type Transaction } from "./handle.js";

/** IDs that depend only on the delivery and on how many were asked for before. */
export function replayIds(deliveryId: string): () => string {
  let calls = 0;
  return () => {
    const hex = createHash("sha256").update(`${deliveryId}:${calls++}`).digest("hex");
    // Version 8 is the UUID version for custom, non-random schemes.
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      `8${hex.slice(13, 16)}`,
      `8${hex.slice(17, 20)}`,
      hex.slice(20, 32),
    ].join("-");
  };
}

/** Handles one captured delivery and returns what it would have published. */
export async function replay(
  { deliveryId, receivedAt, type, messageId, causationId, payload }: CapturedDelivery,
  handlers: Handlers,
  transaction: Transaction,
): Promise<Message[]> {
  const handler = handlers.get(type);
  if (!handler) return [];
  const message = { type, messageId, causationId, payload } as Parameters<typeof handler>[0];
  return handle(message, handler, {
    transaction,
    receivedAt: new Date(receivedAt),
    createId: replayIds(deliveryId),
  });
}

/**
 * The replayer's way in: `POST /deliver` with a captured delivery. Answers
 * `{ published }`, or status 500 with `{ error }` if the handler failed.
 */
export function createReplayServer(
  service: string,
  handlers: Handlers,
  transaction: Transaction,
): Server {
  let busy = false;
  return createServer(async (request, response) => {
    const answer = (status: number, body: object) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(body));

    if (request.method !== "POST" || request.url !== "/deliver")
      return answer(404, { error: "Use POST /deliver" });
    if (busy) return answer(409, { error: "Deliver one message at a time" });
    busy = true;
    try {
      const delivery = parseCapturedDelivery(await json(request));
      if (delivery.service !== service)
        throw new Error(`This is ${service}, but the delivery is for ${delivery.service}`);
      const published = await replay(delivery, handlers, transaction);
      busy = false;
      answer(200, { published });
    } catch (error) {
      busy = false;
      answer(500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}
