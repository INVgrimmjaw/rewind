import type { Message } from "@rewind/contracts";
import { describe, expect, it } from "vitest";
import { handle, type Context, type Handlers, type Runtime } from "../src/handle.js";

const restocked = {
  messageId: "restock-1",
  type: "inventory.restocked",
  occurredAt: "2026-12-25T00:00:00.000Z",
  causationId: null,
  payload: { sku: "A", qty: 1 },
};
const event = { id: "added-1", sku: "A", qty: 1, onHand: 1, reserved: 0 };

/** Runs one message and records the order in which things happen. */
async function run(
  handler: (message: Message<"inventory.restocked">, ctx: Context) => Promise<void>,
  value: unknown = restocked,
) {
  const log: string[] = [];
  const sent: Message[] = [];
  const runtime: Runtime = {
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
    send: async (messages) => {
      log.push("send");
      sent.push(...messages);
    },
    now: () => new Date("2026-12-25T12:00:00.000Z"),
    id: () => "id-1",
  };
  const handlers: Handlers = new Map([["inventory.restocked", handler as never]]);
  const error = await handle(value, handlers, runtime).then(
    () => undefined,
    (e: unknown) => e,
  );
  return { log, sent, error };
}

describe("handle", () => {
  it("publishes only after the transaction commits", async () => {
    const { log, sent } = await run((_, ctx) => ctx.publish("stock.added", event));
    expect(log).toEqual(["begin", "commit", "send"]);
    expect(sent).toEqual([
      {
        messageId: "added-1",
        type: "stock.added",
        occurredAt: "2026-12-25T12:00:00.000Z",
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
    expect(log).toEqual(["begin", "rollback"]);
    expect(error).toBe(failure);
  });

  it("rolls back when the handler publishes an invalid event", async () => {
    const { log, error } = await run((_, ctx) =>
      ctx.publish("stock.added", { ...event, qty: -1 }),
    );
    expect(log).toEqual(["begin", "rollback"]);
    expect(error).toBeDefined();
  });

  it("rejects an invalid message before running anything", async () => {
    const { log, error } = await run(async () => {}, { ...restocked, payload: {} });
    expect(log).toEqual([]);
    expect(error).toBeDefined();
  });

  it("ignores event types without a handler", async () => {
    const { log, error } = await run(async () => {}, {
      ...restocked,
      type: "payment.completed",
      payload: { orderId: "1", sku: "A", amount: 1 },
    });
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

  it("gives handlers the runtime's clock and IDs", async () => {
    await run(async (_, ctx) => {
      expect(ctx.now().toISOString()).toBe("2026-12-25T12:00:00.000Z");
      expect(ctx.id()).toBe("id-1");
    });
    expect.assertions(2);
  });
});
