import { parseCapturedDelivery } from "@rewind/contracts";
import { describe, expect, it } from "vitest";
import { capturesOf, summarise } from "../src/record.js";

const capture = (seq: number, service = "inventory") => ({
  schemaVersion: 1,
  deliveryId: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
  service,
  seq,
  receivedAt: `2026-12-25T14:03:0${seq}.000Z`,
  source: { topic: "shop.inventory", partition: 0, offset: seq },
  type: "inventory.restocked",
  messageId: "restock-1",
  causationId: null,
  entities: ["sku:A"],
  payload: { sku: "A", qty: 1 },
});
async function* stream(...values: unknown[]) {
  yield* values;
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

describe("recorder", () => {
  it("keeps one service's deliveries, duplicates included", async () => {
    const source = stream(capture(1), capture(1, "orders"), capture(2), capture(2, "orders"));
    expect(await collect(capturesOf("inventory", source))).toEqual([
      capture(1),
      capture(2),
    ]);
  });

  it("rejects invalid, out-of-order and missing captures", async () => {
    const read = (...values: unknown[]) =>
      collect(capturesOf("inventory", stream(...values)));
    await expect(read({ ...capture(1), seq: null })).rejects.toThrow();
    await expect(read(capture(2), capture(1))).rejects.toThrow("out of order");
    await expect(read(capture(1, "orders"))).rejects.toThrow("Nothing has been captured");
  });

  it("summarises what passed through", async () => {
    async function* parsed() {
      for (const seq of [1, 2, 5]) yield parseCapturedDelivery(capture(seq));
    }
    const summary = summarise("inventory", parsed());
    expect(await collect(summary.deliveries)).toHaveLength(3);
    expect(summary.result()).toEqual({
      messageCount: 3,
      firstSeq: 1,
      lastSeq: 5,
      startedAt: "2026-12-25T14:03:01.000Z",
      endedAt: "2026-12-25T14:03:05.000Z",
    });
  });
});
