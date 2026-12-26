import { describe, expect, it, vi } from "vitest";
import type { JobRunner } from "../src/runner.js";
import { Crash, needsAll, outcome, recordingOf, World } from "./world.js";

const needed = [3, 11, 20, 21];
const recording = recordingOf(30);
const fails = needsAll(needed);
const duplicatesOf = (list: string[]) => list.filter((id, i) => list.indexOf(id) !== i);

/** Everything that decides the result, without what depends on timing. */
const pathOf = (world: World) =>
  [...world.saved.values()]
    .filter((r) => r.verdict?.outcome.verdict === "FAIL")
    .filter((r, _, all) => !all.some((o) => o.round === r.round && o.index < r.index))
    .map((r) => `${r.jobId} ${r.hash}`)
    .sort();

it("shrinks through jobs, and replays no candidate twice", async () => {
  const world = new World(fails);
  expect(await world.session(recording)).toMatchObject({ status: "DONE", seqs: needed });
  expect(duplicatesOf(world.executed)).toEqual([]);
  const replayed = [...world.saved.values()].filter((r) => r.verdict?.source === "replay");
  const searched = replayed.filter((r) => r.phase === "shrink").map((r) => r.hash);
  expect(duplicatesOf(searched)).toEqual([]);
  expect([...world.saved.values()].some((r) => r.verdict?.source === "repeat")).toBe(true);
});

it("gives the same result whatever order the replays finish in", async () => {
  const inOrder = new World(fails);
  const expected = await inOrder.session(recording);
  for (const pick of [
    (n: number) => n - 1,
    (n: number) => Math.floor(Math.random() * n),
    (n: number) => Math.floor(n / 2),
  ]) {
    const world = new World(fails);
    world.pick = pick;
    expect(await world.session(recording)).toEqual(expected);
    expect(pathOf(world)).toEqual(pathOf(inOrder));
  }
});

it("cancels the rest of a round as soon as a candidate fails", async () => {
  const world = new World(({ seqs }) => ({ ...needsAll([1])({ seqs }), seq: seqs.at(-1)! }));
  await world.session(recordingOf(8));
  // Round 3 is the first two halves, and the needed message is in the first.
  expect(world.cancelledAbove.get(3)).toBe(0);
  expect(world.executed).not.toContain("ses_1.3.1");
});

it("resumes after a crash at any point, without repeating finished replays", async () => {
  const uninterrupted = new World(fails);
  const expected = await uninterrupted.session(recording);
  let crashes = 0;
  for (let crashAt = 1; ; crashAt++) {
    const world = new World(fails);
    const first = await world.session(recording, { crashAt }).catch((error: unknown) => {
      if (error instanceof Crash) return undefined;
      throw error;
    });
    if (first) break; // It finished before reaching that operation.
    crashes++;
    const finished = [...world.saved.values()].filter((r) => r.verdict).map((r) => r.jobId);
    const before = world.executed.length;
    expect(await world.session(recording)).toEqual(expected);
    expect(pathOf(world)).toEqual(pathOf(uninterrupted));
    const after = world.executed.slice(before);
    expect(after.filter((jobId) => finished.includes(jobId))).toEqual([]);
    // At most the one job whose confirmation the crash lost is published twice.
    expect(duplicatesOf(world.published).length).toBeLessThanOrEqual(1);
  }
  expect(crashes).toBeGreaterThan(300);
}, 60_000);

it("refuses to resume with verdicts from another search", async () => {
  const world = new World(fails);
  await world.session(recording);
  await expect(world.session(recordingOf(29))).rejects.toThrow("does not match");
});

it("ignores repeated and late verdicts", async () => {
  const world = new World(fails);
  let runner!: JobRunner;
  world.answer = (job) => {
    // Every earlier job is reported again, now with the opposite verdict.
    for (const saved of world.saved.values())
      if (saved.verdict)
        runner.verdict({
          ...saved,
          verdict: {
            source: "replay",
            outcome: outcome(saved.verdict.outcome.verdict === "FAIL" ? "PASS" : "FAIL"),
          },
        });
    return fails(job);
  };
  const result = await world.session(recording, { onRunner: (r) => (runner = r) });
  expect(result).toMatchObject({ status: "DONE", seqs: needed });
});

it("ends when a job is dead, and does not reuse its verdict", async () => {
  const world = new World((job) =>
    job.round === 3 && job.candidateIndex === 1 ? "dead" : fails(job),
  );
  const result = await world.session(recording);
  expect(result).toMatchObject({ status: "DONE", seqs: needed });
  const { hash } = world.saved.get("ses_1.3.1")!;
  const same = [...world.saved.values()].filter((r) => r.hash === hash);
  expect(same.filter((r) => r.verdict?.source === "repeat")).toEqual([]);
});

describe("the cache", () => {
  const cached = async (value: (hash: string) => unknown) => {
    const first = new World(fails);
    await first.session(recording);
    const second = new World(fails);
    for (const { hash, verdict } of first.saved.values())
      if (verdict) second.cache.set(hash, value(hash) ?? verdict.outcome);
    const result = await second.session(recording);
    expect(result).toMatchObject({ status: "DONE", seqs: needed });
    return second;
  };

  it("answers everything except confirming and verifying", async () => {
    const world = await cached(() => undefined);
    const phases = world.executed.map((jobId) => world.saved.get(jobId)!.phase);
    expect(phases).toEqual([...Array(3).fill("confirm"), ...Array(3).fill("verify")]);
  });

  it("is ignored if its contents are not valid", async () => {
    const world = await cached(() => ({ verdict: "MAYBE" }));
    expect(world.executed.length).toBeGreaterThan(6);
  });
});

it("stops when the user cancels, and tells the workers", async () => {
  const controller = new AbortController();
  const world = new World((job) => {
    if (job.round === 4) controller.abort(new Error("cancelled by the user"));
    return fails(job);
  });
  let runner!: JobRunner;
  await expect(
    world.session(recording, { signal: controller.signal, onRunner: (r) => (runner = r) }),
  ).rejects.toThrow("cancelled by the user");
  await runner.cancelUnfinished();
  for (const { round, verdict } of world.saved.values())
    if (!verdict) expect(world.cancelledAbove.get(round)).toBe(-1);
});

describe("checkUp", () => {
  it("publishes a lost job again, but only after its time is up", async () => {
    let lost = true;
    const world = new World((job) => {
      if (job.jobId === "ses_1.0.1" && lost) return undefined;
      return fails(job);
    });
    let runner!: JobRunner;
    const session = world.session(recording, { onRunner: (r) => (runner = r) });
    await vi.waitFor(() => expect(world.executed).toHaveLength(3));
    lost = false;
    await runner.checkUp();
    expect(duplicatesOf(world.published)).toEqual([]);
    await runner.checkUp(performance.now() + 10 * 60_000);
    expect(duplicatesOf(world.published)).toEqual(["ses_1.0.1"]);
    expect(await session).toMatchObject({ status: "DONE", seqs: needed });
  });

  it("picks up a verdict that another process saved", async () => {
    const world = new World((job) => (job.jobId === "ses_1.0.1" ? undefined : fails(job)));
    let runner!: JobRunner;
    const session = world.session(recording, { onRunner: (r) => (runner = r) });
    await vi.waitFor(() => expect(world.executed).toHaveLength(3));
    world.saved.get("ses_1.0.1")!.verdict = {
      outcome: fails({ seqs: needed }),
      source: "replay",
    };
    await runner.checkUp();
    expect(await session).toMatchObject({ status: "DONE", seqs: needed });
  });
});
