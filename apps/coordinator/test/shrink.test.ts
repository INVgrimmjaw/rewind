import { describe, expect, it } from "vitest";
import { shrink, type Candidate, type Outcome } from "../src/shrink.js";
import { needsAll, outcome, recordingOf } from "./world.js";

const needed = [3, 11, 20, 21];

/** Runs the search against a function, and lists what it asked for. */
async function run(
  answer: (candidate: Candidate) => Partial<Outcome>,
  { slice = false, length = 30, related = needed } = {},
) {
  const asked: Candidate[] = [];
  const statuses: string[] = [];
  const result = await shrink({
    recording: recordingOf(length, related),
    slice,
    replay: async (candidate) => {
      asked.push(candidate);
      return { ...outcome("PASS"), infrastructure: false, ...answer(candidate) };
    },
    onStatus: async (status) => void statuses.push(status),
  });
  return { result, asked, statuses, of: (phase: string) => asked.filter((c) => c.phase === phase) };
}
const fails = needsAll(needed);

it("confirms, shortens, slices, shrinks and verifies", async () => {
  const { result, asked, of, statuses } = await run(fails, { slice: true });
  expect(result).toEqual({
    status: "DONE",
    seqs: needed,
    violation: { key: "sku:A", description: "onHand of A is -1" },
    states: [],
    notes: [],
  });
  expect(statuses).toEqual(["CONFIRMING", "SHRINKING", "VERIFYING"]);
  expect(of("confirm").map((c) => [c.seqs.length, c.expected, c.fresh])).toEqual(
    Array(3).fill([30, null, true]),
  );
  expect(of("shorten").map((c) => c.seqs.at(-1))).toEqual([21]);
  expect(of("slice").map((c) => c.seqs)).toEqual([needed]);
  expect(of("shrink").length).toBeGreaterThan(0);
  expect(of("verify").map((c) => [c.seqs, c.fresh])).toEqual(Array(3).fill([needed, true]));
  // After the first violation is known, every replay must look for that one.
  expect(asked.slice(3).every((c) => c.expected === "sku:A")).toBe(true);
  const positions = asked.map((c) => `${c.round}.${c.index}`);
  expect(new Set(positions).size).toBe(positions.length);
});

it("searches the shortened recording when slicing is off", async () => {
  const { result, of } = await run(fails);
  expect(result).toMatchObject({ status: "DONE", seqs: needed });
  expect(of("slice")).toEqual([]);
});

describe("shortening", () => {
  it.each([
    ["does not fail", { verdict: "PASS" }],
    ["fails at another message", { ...fails({ seqs: needed }), seq: 20 }],
    ["cannot be replayed", { verdict: "UNRESOLVED", infrastructure: true, reason: "dead" }],
  ] as [string, Partial<Outcome>][])("uses the full recording if it %s", async (_, shortened) => {
    const { result, of } = await run((c) => (c.phase === "shorten" ? shortened : fails(c)));
    expect(result).toMatchObject({ status: "DONE", seqs: needed });
    expect((result as { notes: string[] }).notes).toHaveLength(1);
    expect(of("shrink").some((c) => c.seqs.includes(29))).toBe(true);
  });

  it("is skipped if the last message broke the invariant", async () => {
    const { of } = await run(fails, { length: 22 });
    expect(of("shorten")).toEqual([]);
  });
});

it("searches everything before the violation if the slice does not fail", async () => {
  const { result, of } = await run(fails, { slice: true, related: [3, 20, 21] });
  expect(of("slice").map((c) => c.seqs)).toEqual([[3, 20, 21]]);
  expect(result).toMatchObject({ status: "DONE", seqs: needed });
  expect((result as { notes: string[] }).notes[0]).toContain("all 22 were searched");
});

describe("recordings that cannot be shrunk", () => {
  it.each([
    ["PASS", {}, "PASS"],
    ["UNRESOLVED", { seq: 4, reason: "boom" }, "UNRESOLVED at seq 4: boom"],
  ] as const)("reports NOT_REPRODUCED for %s", async (verdict, extra, reason) => {
    const { result, asked } = await run(() => outcome(verdict, extra));
    expect(result).toEqual({ status: "NOT_REPRODUCED", reason });
    expect(asked).toHaveLength(3);
  });

  it.each([
    ["verdict", outcome("PASS")],
    ["violation", { ...fails({ seqs: needed }), violation: { key: "sku:B", description: "" } }],
    ["message", { ...fails({ seqs: needed }), seq: 20 }],
  ])("reports FLAKY if one confirming replay has another %s", async (_, odd) => {
    const { result, asked } = await run((c) => (c.index === 2 ? odd : fails(c)));
    expect(result.status).toBe("FLAKY");
    expect(asked).toHaveLength(3);
  });

  it("reports FLAKY if the result does not fail every time", async () => {
    const { result } = await run((c) =>
      c.phase === "verify" && c.index === 1 ? outcome("PASS") : fails(c),
    );
    expect(result.status).toBe("FLAKY");
  });

  it.each(["confirm", "verify"])("reports ERROR if it cannot %s", async (phase) => {
    const { result } = await run((c) =>
      c.phase === phase && c.index === 1
        ? { verdict: "UNRESOLVED", infrastructure: true, reason: "database down" }
        : fails(c),
    );
    expect(result).toMatchObject({ status: "ERROR" });
    expect((result as { reason: string }).reason).toContain("database down");
  });
});

it("says so when candidates could not be replayed", async () => {
  const { result } = await run((c) =>
    c.round === 3 && c.index === 1
      ? { verdict: "UNRESOLVED", infrastructure: true, reason: "dead" }
      : fails(c),
  );
  expect(result).toMatchObject({ status: "DONE", seqs: needed });
  expect((result as { notes: string[] }).notes[0]).toContain("1 candidate could not be replayed");
});

it("reports the messages that are left, and the states of the result", async () => {
  const remaining: number[][] = [];
  const states = [{ onHand: 1 }, { onHand: 1 }, { onHand: 0 }, { onHand: -1 }];
  const result = await shrink({
    recording: recordingOf(30, needed),
    slice: false,
    replay: async (candidate) => ({
      ...fails(candidate),
      ...(candidate.phase === "verify" && { states }),
      infrastructure: false,
    }),
    onRemaining: async (seqs, violation) => {
      expect(violation.key).toBe("sku:A");
      remaining.push(seqs);
    },
  });
  expect(result).toMatchObject({ status: "DONE", states });
  expect(remaining.slice(0, 2).map((seqs) => seqs.length)).toEqual([30, 22]);
  expect(remaining.at(-1)).toEqual(needed);
  for (const [i, seqs] of remaining.entries())
    if (i > 0) expect(seqs.length).toBeLessThan(remaining[i - 1]!.length);
});
