import type { Message } from "@rewind/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createPlan, expectedOutcome, sendTraffic } from "../src/index.js";

const options = fc.record({
  seed: fc.integer({ min: 0, max: 2 ** 32 - 1 }),
  orders: fc.integer({ min: 1, max: 300 }),
});
const negative = (onHand: Map<string, number>) => [...onHand].filter(([, n]) => n < 0);

describe("createPlan", () => {
  it("gives the same plan for the same seed", () => {
    fc.assert(
      fc.property(options, (o) => {
        expect(createPlan(o)).toEqual(createPlan(o));
      }),
    );
  });

  it("gives different plans for different seeds", () => {
    expect(createPlan({ seed: 1, orders: 50 })).not.toEqual(createPlan({ seed: 2, orders: 50 }));
  });

  // Pins the output: a changed generator would invalidate saved seeds.
  it("keeps seed 42 stable", () => {
    const { orders, duplicate } = createPlan({ seed: 42, orders: 200 });
    expect({ first: orders[0], duplicate }).toMatchInlineSnapshot(`
      {
        "duplicate": {
          "amount": 8772,
          "messageId": "request-0152",
          "orderId": "order-0152",
          "qty": 1,
          "sku": "SKU-0024",
        },
        "first": {
          "amount": 6896,
          "messageId": "request-0001",
          "orderId": "order-0001",
          "qty": 2,
          "sku": "SKU-0017",
        },
      }
    `);
  });

  it("makes the requested number of orders, each with its own ID", () => {
    fc.assert(
      fc.property(options, (o) => {
        const { orders, restocks } = createPlan(o);
        expect(new Set(orders.map((x) => x.orderId)).size).toBe(o.orders);
        expect(new Set(restocks.map((x) => x.messageId)).size).toBe(restocks.length);
      }),
    );
  });

  it("only goes negative with the duplicate, and only for its SKU", () => {
    fc.assert(
      fc.property(options, (o) => {
        const plan = createPlan(o);
        expect(negative(expectedOutcome(plan, { duplicate: false }).onHand)).toEqual([]);
        expect(negative(expectedOutcome(plan, { duplicate: true }).onHand)).toEqual([
          [plan.duplicate.sku, -1],
        ]);
      }),
    );
  });

  it("gives the duplicate's SKU one restock of 1 and one order", () => {
    fc.assert(
      fc.property(options, (o) => {
        const { restocks, orders, duplicate } = createPlan(o);
        expect(restocks.filter((r) => r.sku === duplicate.sku).map((r) => r.qty)).toEqual([1]);
        expect(orders.filter((x) => x.sku === duplicate.sku)).toEqual([duplicate]);
      }),
    );
  });

  it("rejects an empty run", () => {
    expect(() => createPlan({ seed: 1, orders: 0 })).toThrow();
  });
});

it("sends no orders until every restock is applied", async () => {
  const plan = createPlan({ seed: 42, orders: 20 });
  const sent: Message[] = [];
  let applied = () => {};
  let waitingFor: readonly string[] = [];
  const done = sendTraffic(plan, {
    send: async (messages) => void sent.push(...messages),
    restocksApplied: (ids) => {
      waitingFor = ids;
      return new Promise((resolve) => (applied = resolve));
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(waitingFor).toEqual(plan.restocks.map((r) => r.messageId));
  expect(new Set(sent.map((m) => m.type))).toEqual(new Set(["inventory.restocked"]));

  applied();
  await done;
  expect(sent.slice(plan.restocks.length).map((m) => m.messageId)).toEqual(
    plan.orders.map((o) => o.messageId),
  );
});
