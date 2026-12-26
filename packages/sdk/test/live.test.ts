import type { CapturedDelivery, EventType, Message, Payload } from "@rewind/contracts";
import { describe, expect, it } from "vitest";
import type { Context, Handler, ReceivedMessage } from "../src/handle.js";
import { receive, type Redactions } from "../src/live.js";

const restocked = {
  messageId: "restock-1",
  type: "inventory.restocked",
  occurredAt: "2026-12-25T00:00:00.000Z",
  causationId: null,
  payload: { sku: "A", qty: 5 },
};
const event = { id: "added-1", sku: "A", qty: 1, onHand: 1, reserved: 0 };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface RunOptions {
  redact?: Redactions;
  captureError?: Error;
}

/** Receives values one after another, and records the order in which things happen. */
async function run(
  handler: (message: ReceivedMessage<"inventory.restocked">, ctx: Context) => Promise<void>,
  values: unknown[] = [restocked],
  { redact = {}, captureError }: RunOptions = {},
) {
  const log: string[] = [];
  const sent: Message[] = [];
  const captured: CapturedDelivery[] = [];
  let ids = 0;
  let seq = 0;
  let clock = Date.parse("2026-12-25T12:00:00.000Z");
  const receiveAll = async () => {
    for (const [offset, value] of values.entries())
      await receive(
        { value, source: { topic: "shop.inventory", partition: 0, offset } },
        new Map<EventType, Handler<EventType>>([["inventory.restocked", handler as never]]),
        {
          service: "inventory",
          redact,
          transaction: async (work) => {
            log.push("begin");
            try {
              await work({ query: async () => ({ rows: [], rowCount: 0 }) });
            } catch (error) {
              log.push("rollback");
              throw error;
            }
            log.push("commit");
          },
          nextSeq: async () => ++seq,
          capture: async (delivery) => {
            if (captureError) throw captureError;
            log.push("capture");
            captured.push(delivery);
          },
          send: async (messages) => {
            log.push("send");
            sent.push(...messages);
          },
          now: () => new Date((clock += 1000)),
          randomId: () => uuid(++ids),
        },
      );
  };
  const error = await receiveAll().then(
    () => undefined,
    (e: unknown) => e,
  );
  return { log, sent, captured, error };
}

describe("handling", () => {
  it("captures first, and publishes only after the transaction commits", async () => {
    const { log, sent } = await run((_, ctx) => ctx.publish("stock.added", event));
    expect(log).toEqual(["capture", "begin", "commit", "send"]);
    expect(sent).toEqual([
      {
        messageId: "added-1",
        type: "stock.added",
        occurredAt: "2026-12-25T12:00:01.000Z",
        causationId: "restock-1",
        payload: { sku: "A", qty: 1, onHand: 1, reserved: 0 },
      },
    ]);
  });

  it("rolls back and publishes nothing when the handler fails", async () => {
    const failure = new Error("boom");
    const { log, error } = await run(async (_, ctx) => {
      await ctx.publish("stock.added", event);
      throw failure;
    });
    expect(log).toEqual(["capture", "begin", "rollback"]);
    expect(error).toBe(failure);
  });

  it("rolls back when the handler publishes an invalid event", async () => {
    const { log, error } = await run((_, ctx) =>
      ctx.publish("stock.added", { ...event, qty: -1 }),
    );
    expect(log).toEqual(["capture", "begin", "rollback"]);
    expect(error).toBeDefined();
  });

  it("rejects an invalid message before running anything", async () => {
    const { log, error } = await run(async () => {}, [{ ...restocked, payload: {} }]);
    expect(log).toEqual([]);
    expect(error).toBeDefined();
  });

  it("ignores and does not capture event types without a handler", async () => {
    const { log, error } = await run(async () => {}, [
      { ...restocked, type: "payment.completed", payload: { orderId: "1", sku: "A", amount: 1 } },
    ]);
    expect(log).toEqual([]);
    expect(error).toBeUndefined();
  });

  it("can publish the same messageId twice", async () => {
    const { sent } = await run(async (_, ctx) => {
      await ctx.publish("stock.added", event);
      await ctx.publish("stock.added", event);
    });
    expect(sent.map((m) => m.messageId)).toEqual(["added-1", "added-1"]);
  });

  it("gives handlers the time of receipt and the runtime's IDs", async () => {
    let seen: unknown;
    const { captured } = await run(async (_, ctx) => {
      seen = { first: ctx.now().toISOString(), again: ctx.now().toISOString(), id: ctx.id() };
    });
    const receivedAt = captured[0]!.receivedAt;
    expect(seen).toEqual({ first: receivedAt, again: receivedAt, id: uuid(2) });
  });
});

describe("capture", () => {
  it("writes the README format", async () => {
    const { captured } = await run(async () => {});
    expect(captured).toEqual([
      {
        schemaVersion: 1,
        deliveryId: uuid(1),
        service: "inventory",
        seq: 1,
        receivedAt: "2026-12-25T12:00:01.000Z",
        source: { topic: "shop.inventory", partition: 0, offset: 0 },
        type: "inventory.restocked",
        messageId: "restock-1",
        causationId: null,
        entities: ["sku:A"],
        payload: { sku: "A", qty: 5 },
      },
    ]);
  });

  it("records a duplicate as its own delivery with the same messageId", async () => {
    const { captured } = await run(async () => {}, [restocked, restocked]);
    expect(captured.map((d) => d.messageId)).toEqual(["restock-1", "restock-1"]);
    expect(new Set(captured.map((d) => d.deliveryId)).size).toBe(2);
    expect(captured.map((d) => d.seq)).toEqual([1, 2]);
  });

  it("does not run the handler if the capture fails", async () => {
    const captureError = new Error("Kafka is down");
    const { log, error } = await run(async () => {}, [restocked], { captureError });
    expect(log).toEqual([]);
    expect(error).toBe(captureError);
  });

  it("redacts the capture but not what the handler sees", async () => {
    let seen: Payload<"inventory.restocked"> | undefined;
    const { captured } = await run(
      async (message) => void (seen = message.payload),
      [restocked],
      { redact: { "inventory.restocked": { sku: "hidden" } } },
    );
    expect(seen).toEqual({ sku: "A", qty: 5 });
    expect(captured[0]!.payload).toEqual({ sku: "hidden", qty: 5 });
    expect(JSON.stringify(captured)).not.toContain('sku:A"');
  });

  it("refuses a redaction that could not be replayed", async () => {
    const { log, error } = await run(async () => {}, [restocked], {
      redact: { "inventory.restocked": { qty: 0 } },
    });
    expect(log).toEqual([]);
    expect(error).toBeDefined();
  });
});
