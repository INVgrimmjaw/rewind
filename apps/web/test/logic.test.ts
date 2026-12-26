import type { SessionDetails, Status } from "@rewind/api/types";
import { describe, expect, it } from "vitest";
import { indexAt, layout } from "../src/field.js";
import { parseRoute, recordingPath, sessionPath } from "../src/route.js";
import { applyEvent, initialSession, isFinal } from "../src/session.js";
import { countTypes, describeMessage, duration, explain, typeName } from "../src/text.js";

const session = (changes: Partial<SessionDetails> = {}): SessionDetails => ({
  id: "ses_1",
  recordingId: "small",
  invariant: "stock-not-negative",
  status: "SHRINKING",
  slice: true,
  startedAt: null,
  endedAt: null,
  cancelling: false,
  violation: null,
  remainingCount: null,
  round: null,
  counts: { replayed: 0, repeated: 0, cached: 0, running: 0 },
  reason: null,
  result: null,
  ...changes,
});

describe("addresses", () => {
  it("lead to screens, and back to the same ID", () => {
    expect(parseRoute("/")).toEqual({ screen: "recordings" });
    const id = "day 1/50%";
    expect(parseRoute(recordingPath(id))).toEqual({ screen: "timeline", recordingId: id });
    expect(parseRoute(sessionPath(id))).toEqual({ screen: "session", sessionId: id });
  });

  it.each(["/recordings", "/nope", "/nope/1", "/sessions/1/2", "/sessions/%"])(
    "%s is unknown",
    (path) => expect(parseRoute(path)).toEqual({ screen: "unknown" }),
  );
});

describe("the field of marks", () => {
  it.each([
    [86, 1200, 440],
    [5088, 1200, 440],
    [5088, 700, 440],
    [1, 328, 520],
    [0, 328, 520],
  ])("has a place for each of %i messages in %i px", (total, width, height) => {
    const { columns, rows, cell } = layout(total, width, height);
    expect(columns * rows).toBeGreaterThanOrEqual(total);
    expect(columns * cell).toBeLessThanOrEqual(width);
    expect(rows * cell).toBeLessThanOrEqual(height);
  });

  it("grows beyond its height before marks get too small to see", () => {
    expect(layout(100_000, 328, 520)).toMatchObject({ cell: 5 });
  });

  it("knows which message is under a point", () => {
    const grid = { columns: 10, rows: 3, cell: 20 };
    expect(indexAt(grid, 25, 0, 0)).toBe(0);
    expect(indexAt(grid, 25, 199, 25)).toBe(19);
    expect(indexAt(grid, 25, 90, 45)).toBe(24);
    expect(indexAt(grid, 25, 110, 45)).toBeUndefined(); // After the last message.
    expect(indexAt(grid, 25, 205, 5)).toBeUndefined(); // Right of the last column.
    expect(indexAt(grid, 25, -1, 5)).toBeUndefined();
  });
});

describe("live progress", () => {
  it("keeps the remaining messages when an event leaves them out", () => {
    const first = applyEvent(initialSession, { session: session(), remaining: [1, 2] });
    expect(first.remaining).toEqual([1, 2]);
    const second = applyEvent({ ...first, reconnecting: true }, { session: session() });
    expect(second).toMatchObject({ remaining: [1, 2], reconnecting: false });
    expect(applyEvent(second, { session: session(), remaining: null }).remaining).toBeNull();
  });
});

describe("texts", () => {
  const states: Status[] = [
    "QUEUED",
    "CONFIRMING",
    "SHRINKING",
    "VERIFYING",
    "DONE",
    "NOT_REPRODUCED",
    "FLAKY",
    "CANCELLED",
    "ERROR",
  ];
  it.each(states)("explain %s, also before anything else is known", (status) => {
    const { title, detail } = explain(session({ status }), undefined);
    expect(title).toMatch(/^\S/);
    expect(detail).toMatch(/\.$/);
    expect(title + detail).not.toMatch(/undefined|null|NaN/);
  });

  it("say how far a search is, and how it ended", () => {
    const violation = { key: "sku:A", description: "onHand of A is -1" };
    const searching = explain(session({ remainingCount: 1272, violation }), 5088);
    expect(searching.title).toBe("1,272 of 5,088 messages could be the cause");
    expect(searching.detail).toContain("onHand of A is -1. ");
    const failed = explain(session({ status: "ERROR", reason: "Job 3 failed 4 times" }), 5088);
    expect(failed.detail).toBe("Job 3 failed 4 times.");
  });

  it("say that a search is being cancelled, until it has ended", () => {
    expect(explain(session({ cancelling: true }), 5).title).toBe("Cancelling the search");
    expect(states.filter(isFinal)).toEqual(states.slice(4));
  });

  it("describe messages", () => {
    expect(typeName("payment.completed")).toBe("Payment completed");
    expect(
      describeMessage({ payload: { orderId: "order-3", sku: "A", qty: 2, amount: 500 } }),
    ).toBe("2 × A for order-3");
    expect(describeMessage({ payload: { orderId: "order-3", sku: "A", amount: 500 } })).toBe(
      "A for order-3",
    );
    expect(describeMessage({ payload: { sku: "A", qty: 1 } })).toBe("1 × A");
  });

  it.each([
    [0, "0 s"],
    [-50, "0 s"],
    [9_400, "9 s"],
    [60_000, "1 min"],
    [65_000, "1 min 5 s"],
    [3_600_000, "1 h"],
    [3_725_000, "1 h 2 min"],
  ])("%i ms is %s", (ms, text) => expect(duration(ms)).toBe(text));

  it("count types and duplicates", () => {
    const types = ["order.placed", "payment.completed"] as const;
    const messages: [number, number, 0 | 1][] = [
      [1, 0, 0],
      [2, 1, 0],
      [3, 1, 1],
    ];
    expect(countTypes({ types: [...types], messages })).toEqual({
      duplicates: 1,
      types: [
        { type: "order.placed", total: 1 },
        { type: "payment.completed", total: 2 },
      ],
    });
  });
});
