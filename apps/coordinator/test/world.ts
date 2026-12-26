import { setImmediate as nextTick } from "node:timers/promises";
import type { Job, JobOutcome } from "@rewind/contracts";
import type { SavedReplay } from "@rewind/store";
import { JobRunner, type RunnerPorts } from "../src/runner.js";
import { shrink, type Item, type ShrinkResult } from "../src/shrink.js";

export const options = {
  sessionId: "ses_1",
  recordingUri: "file:///recordings/a.ndjson.gz",
  recordingHash: "recording",
  build: "build",
  invariant: "stock-not-negative",
  cache: true,
};

export const outcome = (verdict: JobOutcome["verdict"], extra = {}): JobOutcome => ({
  verdict,
  handled: 1,
  timedOut: false,
  durationMs: 1,
  ...extra,
});

/** Fails at the last needed message if all of them are present. */
export const needsAll =
  (needed: readonly number[]) =>
  ({ seqs }: Pick<Job, "seqs">): JobOutcome =>
    needed.every((seq) => seqs.includes(seq))
      ? outcome("FAIL", {
          seq: needed.at(-1),
          violation: { key: "sku:A", description: "onHand of A is -1" },
          reason: "onHand of A is -1",
        })
      : outcome("PASS");

export const recordingOf = (length: number, related: readonly number[] = []): Item[] =>
  Array.from({ length }, (_, seq) => ({
    seq,
    entities: related.includes(seq) ? ["sku:A", "order:1"] : [`sku:N${seq}`],
  }));

export class Crash extends Error {}

export interface SessionOptions {
  slice?: boolean;
  crashAt?: number;
  signal?: AbortSignal;
  onRunner?: (runner: JobRunner) => void;
}

/**
 * PostgreSQL, RabbitMQ, Redis and the workers, in memory. It outlives the
 * coordinators that use it, which can be told to crash at a given operation.
 */
export class World {
  readonly saved = new Map<string, SavedReplay>();
  readonly queue: Job[] = [];
  readonly executed: string[] = [];
  readonly cache = new Map<string, unknown>();
  readonly cancelledAbove = new Map<number, number>();
  readonly published: string[] = [];
  answer: (job: Job) => JobOutcome | "dead" | undefined;
  /** Picks which waiting job finishes next. */
  pick: (waiting: number) => number = () => 0;

  constructor(answer: World["answer"]) {
    this.answer = answer;
  }

  /** One coordinator's life. Rejects with `Crash` at operation `crashAt`. */
  async session(
    recording: Item[],
    {
      slice = false,
      crashAt = Infinity,
      signal = new AbortController().signal,
      onRunner = () => {},
    }: SessionOptions = {},
  ): Promise<ShrinkResult> {
    let operations = 0;
    let crashed = false;
    let crash!: (error: Crash) => void;
    const crashing = new Promise<never>((_, reject) => (crash = reject));
    crashing.catch(() => {});
    const step = () => {
      if (crashed || ++operations >= crashAt) {
        crashed = true;
        crash(new Crash());
        throw new Crash();
      }
    };
    const guarded =
      <A extends unknown[], R>(work: (...args: A) => R) =>
      async (...args: A): Promise<Awaited<R>> => {
        step();
        const result = await work(...args);
        step();
        return result;
      };

    const ports: RunnerPorts = {
      loadReplays: guarded(() => [...this.saved.values()].map((r) => ({ ...r }))),
      addReplay: guarded((replay) => {
        if (!this.saved.has(replay.jobId)) this.saved.set(replay.jobId, { ...replay });
      }),
      markPublished: guarded((jobId) => {
        this.saved.get(jobId)!.published = true;
      }),
      publishJob: guarded((job) => {
        this.published.push(job.jobId);
        this.queue.push(job);
      }),
      waitingJobs: async () => this.queue.length,
      cachedVerdict: async (hash) => this.cache.get(hash),
      cancelAbove: async (round, index) => void this.cancelledAbove.set(round, index),
      lockHeld: async () => {},
      onVerdict: () => {},
    };
    const runner = new JobRunner({ ...options, signal }, ports);
    onRunner(runner);

    let over = false;
    const workers = (async () => {
      while (!over && !crashed) {
        await nextTick();
        const [job] = this.queue.splice(this.pick(this.queue.length), 1);
        if (!job) continue;
        if (job.candidateIndex > (this.cancelledAbove.get(job.round) ?? Infinity)) continue;
        this.executed.push(job.jobId);
        const answer = this.answer(job);
        if (!answer) continue;
        const saved = this.saved.get(job.jobId)!;
        saved.verdict ??=
          answer === "dead"
            ? { outcome: outcome("UNRESOLVED", { reason: "dead" }), source: "infrastructure" }
            : { outcome: answer, source: "replay" };
        if (!crashed) runner.verdict({ ...saved });
      }
    })();
    try {
      const work = runner.load().then(() => shrink({ recording, slice, replay: runner.replay }));
      work.catch(() => {});
      return await Promise.race([work, crashing]);
    } finally {
      over = true;
      await workers;
    }
  }
}
