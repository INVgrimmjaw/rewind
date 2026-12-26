import { describe, expect, it, vi } from "vitest";
import { ddmin, type TestFn, type Verdict } from "../src/index.js";

const range = (length: number) => Array.from({ length }, (_, i) => i);

/** Fails when every needed item is present. */
const needsAll =
  <T>(needed: readonly T[]): TestFn<T> =>
  async (candidate) =>
    needed.every((item) => candidate.includes(item)) ? "FAIL" : "PASS";

/** Flushes microtasks and timers so that settled work has been observed. */
const settle = () => vi.waitFor(() => Promise.resolve());

describe("small inputs", () => {
  it.each([[[]], [["a"]]])("returns %j without testing", async (items) => {
    const test = vi.fn<TestFn<string>>(async () => "FAIL");
    expect(await ddmin(items, test)).toEqual(items);
    expect(test).not.toHaveBeenCalled();
  });

  it("reduces two items to one", async () => {
    expect(await ddmin(["a", "b"], needsAll(["b"]))).toEqual(["b"]);
  });

  it("keeps two items when both are needed, testing each half once", async () => {
    const test = vi.fn(needsAll(["a", "b"]));
    expect(await ddmin(["a", "b"], test)).toEqual(["a", "b"]);
    expect(test.mock.calls).toEqual([[["a"]], [["b"]]]);
  });
});

describe("known answers", () => {
  it.each([
    ["scattered", [17, 403, 404, 958]],
    ["adjacent", [500, 501, 502, 503]],
    ["at the start", [0, 1, 2, 3]],
    ["at the end", [996, 997, 998, 999]],
    ["at both ends", [0, 1, 998, 999]],
  ])("reduces 1,000 items to the known 4: %s", async (_, needed) => {
    expect(await ddmin(range(1000), needsAll(needed))).toEqual(needed);
  });

  it("keeps everything when every item is needed", async () => {
    expect(await ddmin(range(13), needsAll(range(13)))).toEqual(range(13));
  });

  it("finds the duplicate payment that makes stock negative", async () => {
    type Message = { type: string; order?: string; sku: string };
    const restock = { type: "inventory.restocked", sku: "A" };
    const placed = { type: "order.placed", order: "42", sku: "A" };
    const paid = { type: "payment.completed", order: "42", sku: "A" };
    const noise = (i: number): Message[] => [
      { type: "inventory.restocked", sku: `N${i}` },
      { type: "order.placed", order: `n${i}`, sku: `N${i}` },
      { type: "payment.completed", order: `n${i}`, sku: `N${i}` },
    ];

    const stockGoesNegative: TestFn<Message> = async (messages) => {
      const onHand = new Map<string, number>();
      const available = new Map<string, number>();
      const reservations = new Set<string>();
      const add = (map: Map<string, number>, sku: string, by: number) =>
        map.set(sku, (map.get(sku) ?? 0) + by);

      for (const { type, order = "", sku } of messages) {
        if (type === "inventory.restocked") {
          add(onHand, sku, 1);
          add(available, sku, 1);
        } else if (type === "order.placed" && (available.get(sku) ?? 0) > 0) {
          add(available, sku, -1);
          reservations.add(order);
        } else if (type === "payment.completed" && reservations.has(order)) {
          add(onHand, sku, -1);
        }
      }
      return [...onHand.values()].some((n) => n < 0) ? "FAIL" : "PASS";
    };

    // The same object twice: a redelivery is equal but must stay distinct.
    const recording = [
      ...range(20).flatMap(noise),
      restock,
      ...noise(20),
      placed,
      ...noise(21),
      paid,
      ...range(20).flatMap((i) => noise(i + 22)),
      paid,
      ...noise(42),
    ];
    expect(await ddmin(recording, stockGoesNegative)).toEqual([
      restock,
      placed,
      paid,
      paid,
    ]);
  });
});

describe("verdicts", () => {
  it("does not reduce to an UNRESOLVED candidate", async () => {
    const test: TestFn<number> = async (candidate) => {
      if (!candidate.includes(3)) return "PASS";
      return candidate.includes(6) ? "FAIL" : "UNRESOLVED";
    };
    expect(await ddmin(range(8), test)).toEqual([3, 6]);
  });

  it("rejects when a test rejects", async () => {
    const error = new Error("sandbox lost");
    await expect(ddmin(range(8), () => Promise.reject(error))).rejects.toBe(error);
  });

  it("rejects when a test throws synchronously", async () => {
    const error = new Error("sandbox lost");
    const test = () => {
      throw error;
    };
    await expect(ddmin(range(8), test)).rejects.toBe(error);
  });

  it("ignores a rejection above the winning index", async () => {
    const test: TestFn<number> = async (candidate) => {
      if (candidate.includes(1)) throw new Error("sandbox lost");
      return "FAIL";
    };
    // Vitest also fails the run if the rejection is left unhandled.
    expect(await ddmin([0, 1], test)).toEqual([0]);
  });
});

describe("rounds", () => {
  /** A test function whose verdicts are released by hand. */
  const manual = () => {
    const pending = new Map<string, (verdict: Verdict) => void>();
    const test: TestFn<string> = (candidate) =>
      new Promise((resolve) => pending.set(candidate.join(""), resolve));
    return { pending, test };
  };

  it("starts every candidate in a round at once", async () => {
    const { pending, test } = manual();
    void ddmin(["a", "b"], test);
    await settle();
    expect([...pending.keys()]).toEqual(["a", "b"]);
  });

  it("picks the lowest failing index even if a higher one finishes first", async () => {
    const { pending, test } = manual();
    const done = vi.fn();
    const result = ddmin(["a", "b"], test);
    void result.then(done);

    pending.get("b")!("FAIL");
    await settle();
    expect(done).not.toHaveBeenCalled();

    pending.get("a")!("FAIL");
    expect(await result).toEqual(["a"]);
  });

  it("does not wait for candidates above the winning index", async () => {
    const { pending, test } = manual();
    const result = ddmin(["a", "b"], test);
    pending.get("a")!("FAIL");
    expect(await result).toEqual(["a"]);
  });
});

it("does not mutate its input", async () => {
  const items = Object.freeze(range(50));
  await ddmin(items, needsAll([7, 31]));
  expect(items).toEqual(range(50));
});
