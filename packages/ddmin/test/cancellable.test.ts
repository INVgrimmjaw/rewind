import { describe, expect, it, vi } from "vitest";
import { cancellableDdmin, ddmin, type Position, type Verdict } from "../src/index.js";

const range = (length: number) => Array.from({ length }, (_, i) => i);
const settle = () => new Promise((resolve) => setTimeout(resolve));

/** Verdicts are released by hand. Keys are the items of a candidate. */
const manual = () => {
  const calls = new Map<
    string,
    Position & { release(verdict: Verdict): void; reject(error: Error): void }
  >();
  const test = (candidate: readonly number[], position: Position) =>
    new Promise<Verdict>((release, reject) =>
      calls.set(candidate.join(), { ...position, release, reject }),
    );
  const aborted = () => [...calls.values()].map(({ signal }) => signal.aborted);
  return { calls, test, aborted };
};

it("numbers rounds from 1 and candidates from 0", async () => {
  const seen: string[] = [];
  await cancellableDdmin(range(3), async (candidate, { round, index }) => {
    seen.push(`${round}.${index}: ${candidate}`);
    return "PASS";
  });
  expect(seen).toEqual([
    "1.0: 0",
    "1.1: 1,2",
    "2.0: 0",
    "2.1: 1",
    "2.2: 2",
    "3.0: 1,2",
    "3.1: 0,2",
    "3.2: 0,1",
  ]);
});

it("takes the same path as ddmin, whatever order the verdicts arrive in", async () => {
  const fails = (candidate: readonly number[]) =>
    [3, 17, 18, 40].every((item) => candidate.includes(item)) ? "FAIL" : "PASS";
  const paths: string[][] = [];
  for (const delay of [() => 0, () => Math.random() * 3]) {
    const path: string[] = [];
    await cancellableDdmin(range(48), async (candidate, { round, index }) => {
      path.push(`${round}.${index}: ${candidate}`);
      await new Promise((resolve) => setTimeout(resolve, delay()));
      return fails(candidate);
    });
    paths.push(path);
  }
  const plain: string[] = [];
  await ddmin(range(48), async (candidate) => {
    plain.push(`${candidate}`);
    return fails(candidate);
  });
  expect(paths[1]).toEqual(paths[0]);
  expect(paths[0]!.map((step) => step.split(": ")[1])).toEqual(plain);
});

describe("signals", () => {
  /** Round 1 passes, so that round 2 has the four chunks 0, 1, 2 and 3. */
  const fourCandidates = async () => {
    const search = manual();
    const result = cancellableDdmin(range(4), search.test);
    await settle();
    for (const call of search.calls.values()) call.release("PASS");
    search.calls.clear();
    await settle();
    expect(search.aborted()).toEqual([false, false, false, false]);
    return { ...search, result };
  };

  it("aborts candidates above a failing one, while lower ones still run", async () => {
    const { calls, aborted, result } = await fourCandidates();
    const done = vi.fn();
    void result.then(done);

    calls.get("2")!.release("FAIL");
    await settle();
    expect(aborted()).toEqual([false, false, false, true]);
    expect(done).not.toHaveBeenCalled();

    calls.get("1")!.release("FAIL");
    await settle();
    expect(aborted()).toEqual([false, false, true, true]);
    expect(done).not.toHaveBeenCalled();

    calls.get("0")!.release("PASS");
    expect(await result).toEqual([1]);
  });

  it("ignores aborted tests that reject", async () => {
    const { calls, result } = await fourCandidates();
    calls.get("0")!.release("FAIL");
    calls.get("3")!.reject(new Error("cancelled"));
    expect(await result).toEqual([0]);
  });

  it("aborts the whole round when a needed verdict rejects", async () => {
    const { calls, aborted, result } = await fourCandidates();
    calls.get("0")!.reject(new Error("sandbox lost"));
    await expect(result).rejects.toThrow("sandbox lost");
    expect(aborted()).toEqual([true, true, true, true]);
  });
});

it("reports each smaller list, and waits before it goes on", async () => {
  const events: string[] = [];
  const result = await cancellableDdmin(
    range(4),
    async (candidate) => {
      events.push(`test ${candidate}`);
      return candidate.includes(1) && candidate.includes(2) ? "FAIL" : "PASS";
    },
    async (remaining) => {
      await settle();
      events.push(`left ${remaining}`);
    },
  );
  expect(result).toEqual([1, 2]);
  expect(events.filter((event) => event.startsWith("left"))).toEqual(["left 1,2,3", "left 1,2"]);
  const reported = events.indexOf("left 1,2,3");
  expect(events.slice(reported + 1).every((event) => !event.includes("0"))).toBe(true);
});
