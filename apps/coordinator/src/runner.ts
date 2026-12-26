import { createHash } from "node:crypto";
import { setImmediate as nextTick } from "node:timers/promises";
import { parseJobOutcome, type Job, type JobOutcome } from "@rewind/contracts";
import { defaultTimeoutMs } from "@rewind/replayer";
import type { Candidate, Outcome, Phase } from "./shrink.js";

/** Where a verdict came from. Only `replay` means that messages were replayed. */
export type Source = "replay" | "repeat" | "cache" | "infrastructure";

/** One job, as saved in PostgreSQL. */
export interface SavedReplay {
  jobId: string;
  phase: Phase;
  round: number;
  index: number;
  hash: string;
  messageCount: number;
  /** RabbitMQ confirmed the job. */
  published: boolean;
  verdict?: { outcome: JobOutcome; source: Source };
}

/** The runner's view of PostgreSQL, RabbitMQ and Redis. */
export interface RunnerPorts {
  loadReplays(): Promise<SavedReplay[]>;
  /** Does nothing if the job is already saved. */
  addReplay(replay: SavedReplay): Promise<void>;
  markPublished(jobId: string): Promise<void>;
  publishJob(job: Job): Promise<void>;
  waitingJobs(): Promise<number>;
  cachedVerdict(hash: string): Promise<unknown>;
  cancelAbove(round: number, index: number): Promise<void>;
  /** Waits until this coordinator may act, or rejects if it never may again. */
  lockHeld(): Promise<void>;
  onVerdict(replay: SavedReplay): void;
}

export interface RunnerOptions {
  sessionId: string;
  recordingUri: string;
  /** Identifies the recording's contents. */
  recordingHash: string;
  build: string;
  invariant: string;
  /** Use verdicts from earlier sessions. */
  cache: boolean;
  /** Aborts when the user cancels the session. */
  signal: AbortSignal;
}

/** Ends one session as `ERROR`. Any other error means the coordinator is broken. */
export class SessionError extends Error {}

/** How long to wait beyond a replay's own limit before assuming a job is lost. */
const LOST_JOB_GRACE_MS = 60_000;

/**
 * Answers the search's questions: from verdicts that are already saved, or by
 * publishing a job and waiting. Everything is saved before it is used, so a new
 * runner for the same session continues where a crashed one stopped.
 */
export class JobRunner {
  readonly #options: RunnerOptions;
  readonly #ports: RunnerPorts;
  readonly #saved = new Map<string, SavedReplay>();
  readonly #byHash = new Map<string, JobOutcome>();
  readonly #waiting = new Map<string, { job: Job; resolve(outcome: Outcome): void }>();
  readonly #cancelledAbove = new Map<number, number>();
  #lastActivity = performance.now();

  constructor(options: RunnerOptions, ports: RunnerPorts) {
    this.#options = options;
    this.#ports = ports;
  }

  /** Reads what an earlier coordinator saved. Call it once, before `replay`. */
  async load(): Promise<void> {
    for (const replay of await this.#ports.loadReplays()) this.#remember(replay);
  }

  /** The search's `replay` function. Rejects if the candidate is cancelled. */
  readonly replay = async (candidate: Candidate): Promise<Outcome> => {
    const { round, index, seqs, phase } = candidate;
    const { sessionId } = this.#options;
    const jobId = `${sessionId}.${round}.${index}`;
    const hash = this.#hash(candidate);
    const known = this.#saved.get(jobId);
    if (known && known.hash !== hash)
      throw new SessionError(`${jobId} does not match what was saved, so the search cannot resume`);
    if (known?.verdict) return toOutcome(known.verdict);

    const signal = AbortSignal.any([
      this.#options.signal,
      ...(candidate.signal ? [candidate.signal] : []),
    ]);
    // A saved failure of a lower candidate must be able to cancel this one first.
    await nextTick();
    if (signal.aborted) {
      if (known) this.#cancel(round, index);
      throw signal.reason;
    }

    const messageCount = seqs.length;
    const replay = known ?? { jobId, phase, round, index, hash, messageCount, published: false };
    if (!known && !candidate.fresh) {
      const earlier = await this.#lookUp(hash);
      signal.throwIfAborted();
      if (earlier) {
        const answered = { ...replay, verdict: earlier };
        await this.#ports.addReplay(answered);
        this.verdict(answered);
        return toOutcome(earlier);
      }
    }

    const job: Job = {
      jobId,
      sessionId,
      round,
      candidateIndex: index,
      recordingUri: this.#options.recordingUri,
      build: this.#options.build,
      seqs,
      invariant: this.#options.invariant,
      expected: candidate.expected,
      timeoutMs: defaultTimeoutMs(seqs.length),
    };
    const answer = Promise.withResolvers<Outcome>();
    answer.promise.catch(() => {}); // It may be cancelled before it is awaited.
    this.#waiting.set(jobId, { job, resolve: answer.resolve });
    // After a restart, the verdict of an earlier job may have arrived since the
    // first look. From here on it reaches the promise.
    const arrived = this.#saved.get(jobId)?.verdict;
    if (arrived) answer.resolve(toOutcome(arrived));
    const onAbort = () => {
      this.#cancel(round, index);
      answer.reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.#ports.lockHeld();
      if (!known) {
        await this.#ports.addReplay(replay);
        this.#remember(replay);
      }
      if (!replay.published && !arrived && !signal.aborted) {
        await this.#ports.publishJob(job);
        await this.#ports.markPublished(jobId);
        this.#lastActivity = performance.now();
      }
      return await answer.promise;
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.#waiting.delete(jobId);
    }
  };

  /** Call it for every verdict of this session, after saving it. */
  verdict(replay: SavedReplay): void {
    this.activity();
    if (this.#saved.get(replay.jobId)?.verdict) return;
    this.#remember(replay);
    this.#ports.onVerdict(replay);
    if (replay.verdict) this.#waiting.get(replay.jobId)?.resolve(toOutcome(replay.verdict));
  }

  /** Call it whenever a worker is heard from. */
  activity(): void {
    this.#lastActivity = performance.now();
  }

  /**
   * Call it regularly. Picks up verdicts that another process saved, and
   * publishes jobs again if RabbitMQ seems to have lost them.
   */
  async checkUp(now = performance.now()): Promise<void> {
    if (this.#waiting.size === 0) return;
    for (const replay of await this.#ports.loadReplays())
      if (replay.verdict && this.#waiting.has(replay.jobId)) this.verdict(replay);

    const jobs = [...this.#waiting.values()].map(({ job }) => job);
    const patience = Math.max(...jobs.map((job) => job.timeoutMs)) + LOST_JOB_GRACE_MS;
    if (now - this.#lastActivity < patience || (await this.#ports.waitingJobs()) > 0) return;
    this.activity();
    for (const job of jobs) await this.#ports.publishJob(job);
  }

  /** Tells workers to skip every job of this session that has no verdict. */
  async cancelUnfinished(): Promise<void> {
    const rounds = [...this.#saved.values()].filter((r) => !r.verdict).map((r) => r.round);
    for (const round of new Set(rounds)) await this.#ports.cancelAbove(round, -1);
  }

  async #lookUp(hash: string): Promise<SavedReplay["verdict"]> {
    const earlier = this.#byHash.get(hash);
    if (earlier) return { outcome: earlier, source: "repeat" };
    if (!this.#options.cache) return undefined;
    try {
      const cached = await this.#ports.cachedVerdict(hash);
      return cached === undefined
        ? undefined
        : { outcome: parseJobOutcome(cached), source: "cache" };
    } catch {
      return undefined; // Not something this version wrote.
    }
  }

  #remember(replay: SavedReplay): void {
    if (this.#saved.get(replay.jobId)?.verdict) return;
    this.#saved.set(replay.jobId, replay);
    if (replay.verdict && replay.verdict.source !== "infrastructure")
      this.#byHash.set(replay.hash, replay.verdict.outcome);
  }

  /** Cancels this candidate and, since the winner is lower, all higher ones. */
  #cancel(round: number, index: number): void {
    if (index - 1 >= (this.#cancelledAbove.get(round) ?? Infinity)) return;
    this.#cancelledAbove.set(round, index - 1);
    // Not awaited: at worst a worker finishes a replay that nobody needs.
    this.#ports.cancelAbove(round, index - 1).catch(() => {});
  }

  /** `build` covers the invariants too, since their code is part of the image. */
  #hash({ seqs, expected }: Candidate): string {
    const { recordingHash, build, invariant } = this.#options;
    return createHash("sha256")
      .update(JSON.stringify([recordingHash, build, invariant, expected, seqs]))
      .digest("hex");
  }
}

function toOutcome({ outcome, source }: NonNullable<SavedReplay["verdict"]>): Outcome {
  return { ...outcome, infrastructure: source === "infrastructure" };
}
