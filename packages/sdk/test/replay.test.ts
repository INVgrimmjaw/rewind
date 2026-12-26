import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { parseCapturedDelivery, type EventType } from "@rewind/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Handler, Transaction } from "../src/handle.js";
import { createReplayServer, replay, replayIds } from "../src/replay.js";

const delivery = parseCapturedDelivery({
  schemaVersion: 1,
  deliveryId: "0b5c1c1e-6f0c-4f5e-9a51-1f1f0e6f7a10",
  service: "inventory",
  seq: 1,
  receivedAt: "2026-12-25T14:03:11.482Z",
  source: { topic: "shop.inventory", partition: 0, offset: 0 },
  type: "inventory.restocked",
  messageId: "restock-1",
  causationId: null,
  entities: ["sku:A"],
  payload: { sku: "A", qty: 1 },
});
const other = "11111111-1111-4111-8111-111111111111";
const transaction: Transaction = (work) =>
  work({ query: async () => ({ rows: [], rowCount: 0 }) });
const handlers = (handler: Handler<"inventory.restocked">) =>
  new Map<EventType, Handler<EventType>>([["inventory.restocked", handler as never]]);

describe("replayIds", () => {
  const take = (deliveryId: string, n: number) => {
    const next = replayIds(deliveryId);
    return Array.from({ length: n }, next);
  };

  it("repeats for the same delivery and differs between calls and deliveries", () => {
    expect(take(delivery.deliveryId, 3)).toEqual(take(delivery.deliveryId, 3));
    expect(new Set([...take(delivery.deliveryId, 3), ...take(other, 3)]).size).toBe(6);
  });

  it("looks like a UUID", () => {
    expect(replayIds(other)()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

describe("replay", () => {
  it("gives identical output every time, with the recorded time", async () => {
    const run = () =>
      replay(
        delivery,
        handlers(async ({ payload }, ctx) => {
          await ctx.publish("stock.added", { id: ctx.id(), ...payload, onHand: 1, reserved: 0 });
        }),
        transaction,
      );
    const first = await run();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      occurredAt: delivery.receivedAt,
      causationId: "restock-1",
    });
    expect(await run()).toEqual(first);
  });
});

describe("createReplayServer", () => {
  let close = () => {};
  afterEach(() => close());

  async function serve(handler: Handler<"inventory.restocked">) {
    const server = createReplayServer("inventory", handlers(handler), transaction);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    close = () => server.close();
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/deliver`;
    return async (body: unknown) => {
      const response = await fetch(url, { method: "POST", body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
  }

  it("returns published events instead of sending them", async () => {
    const deliver = await serve((_, ctx) =>
      ctx.publish("stock.added", { id: "x", sku: "A", qty: 1, onHand: 1, reserved: 0 }),
    );
    expect(await deliver(delivery)).toMatchObject({
      status: 200,
      body: { published: [{ messageId: "x", type: "stock.added" }] },
    });
  });

  it("reports a failing handler and stays usable", async () => {
    let fail = true;
    const deliver = await serve(async () => {
      if (fail) throw new Error("boom");
    });
    expect(await deliver(delivery)).toEqual({ status: 500, body: { error: "boom" } });
    fail = false;
    expect(await deliver(delivery)).toEqual({ status: 200, body: { published: [] } });
  });

  it("refuses a second delivery while one is running", async () => {
    let release = () => {};
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    const deliver = await serve(() => {
      started();
      return new Promise((resolve) => (release = resolve));
    });
    const first = deliver(delivery);
    await running;
    expect(await deliver(delivery)).toMatchObject({ status: 409 });
    release();
    expect(await first).toMatchObject({ status: 200 });
  });

  it("refuses invalid deliveries and other services' deliveries", async () => {
    const deliver = await serve(async () => {});
    expect(await deliver({ ...delivery, seq: "1" })).toMatchObject({ status: 500 });
    expect(await deliver({ ...delivery, service: "orders" })).toMatchObject({ status: 500 });
  });
});
