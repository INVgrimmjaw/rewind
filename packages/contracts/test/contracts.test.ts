import { describe, expect, it } from "vitest";
import { entitiesOf, keyOf, parseCapturedDelivery, parseMessage, TOPICS } from "../src/index.js";

const payment = {
  messageId: "pay-1",
  type: "payment.completed",
  occurredAt: "2026-12-25T14:03:11.482Z",
  causationId: "msg-1",
  payload: { orderId: "42", sku: "A", amount: 499 },
};

describe("parseMessage", () => {
  it("accepts a valid message unchanged", () => {
    expect(parseMessage(payment)).toEqual(payment);
  });

  it.each([
    ["not an object", "payment.completed"],
    ["an unknown type", { ...payment, type: "payment.refunded" }],
    ["a missing messageId", { ...payment, messageId: undefined }],
    ["a bad timestamp", { ...payment, occurredAt: "yesterday" }],
    ["an unknown envelope field", { ...payment, extra: 1 }],
    ["another event's payload", { ...payment, payload: { sku: "A", qty: 1 } }],
    ["a fractional amount", { ...payment, payload: { ...payment.payload, amount: 4.99 } }],
  ])("rejects %s", (_, value) => {
    expect(() => parseMessage(value)).toThrow();
  });

  it("allows negative stock, so that the bug can be reported", () => {
    const committed = {
      ...payment,
      type: "stock.committed",
      payload: { orderId: "42", sku: "A", qty: 1, onHand: -1, reserved: -1 },
    };
    expect(parseMessage(committed)).toEqual(committed);
  });
});

describe("parseCapturedDelivery", () => {
  // The example in README.md.
  const captured = {
    schemaVersion: 1,
    deliveryId: "0b5c1c1e-6f0c-4f5e-9a51-1f1f0e6f7a10",
    service: "inventory",
    seq: 1842,
    receivedAt: "2026-12-25T14:03:11.482Z",
    source: { topic: "shop.payments", partition: 0, offset: 991 },
    type: "payment.completed",
    messageId: "pay_7f3a",
    causationId: "ord_42",
    entities: ["order:42", "sku:A"],
    payload: { orderId: "42", sku: "A", amount: 499 },
  };

  it("accepts the README example unchanged", () => {
    const parsed = parseCapturedDelivery(captured);
    expect(parsed).toEqual(captured);
    expect(entitiesOf(parsed.payload)).toEqual(captured.entities);
  });

  it.each([
    ["another schema version", { schemaVersion: 2 }],
    ["a deliveryId that is not a UUID", { deliveryId: "1" }],
    ["a path as the service name", { service: "../inventory" }],
    ["a negative seq", { seq: -1 }],
    ["a payload of another type", { type: "inventory.restocked" }],
    ["an unknown field", { extra: true }],
  ])("rejects %s", (_, change) => {
    expect(() => parseCapturedDelivery({ ...captured, ...change })).toThrow();
  });

  it("lists only the SKU when there is no order", () => {
    expect(entitiesOf({ sku: "A", qty: 1 })).toEqual(["sku:A"]);
  });
});

describe("routing", () => {
  it("lists each topic once", () => {
    expect([...TOPICS].sort()).toEqual(["shop.inventory", "shop.orders", "shop.payments"]);
  });

  it("keys payments by order and stock events by SKU", () => {
    expect(keyOf(parseMessage(payment))).toBe("42");
    const rejected = {
      ...payment,
      type: "stock.rejected",
      payload: { orderId: "42", sku: "A", qty: 1, onHand: 0, reserved: 0 },
    };
    expect(keyOf(parseMessage(rejected))).toBe("A");
  });
});
