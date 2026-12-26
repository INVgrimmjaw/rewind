import { describe, expect, it } from "vitest";
import { keyOf, parseMessage, TOPICS } from "../src/index.js";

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
