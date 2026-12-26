import { createHash } from "node:crypto";
import {
  parseCommand,
  parseJob,
  parseJobResult,
  type CapturedDelivery,
  type JobOutcome,
} from "@rewind/contracts";
import { QUEUES, type Decision, type Queue, type SharedState } from "@rewind/queue";
import { readRecording, type RecordingStorage } from "@rewind/recordings";
import {
  isFinal,
  type SavedReplay,
  type Session,
  type Source,
  type Status,
  type Store,
} from "@rewind/store";
import { JobRunner, SessionError } from "./runner.js";
import { shrink } from "./shrink.js";

export interface CoordinatorOptions {
  store: Store;
  queue: Queue;
  state: SharedState;
  storage: RecordingStorage;
  /** The code in this image, which is also what its workers replay. */
  build: string;
  /** Called once commands are accepted. */
  onReady?: () => Promise<void>;
}

/** Sent while a session runs. PostgreSQL has everything these say. */
export type Progress =
  | { type: "status"; status: Status }
  | { type: "remaining"; messages: number }
  | { type: "verdict"; phase: string; round: number; messages: number; verdict: string };

const CHECK_UP_MS = 5_000;
const RESULTS_AT_ONCE = 20;

class UserCancelled extends Error {}

/**
 * Runs sessions one after another, starting with any that a previous
 * coordinator left unfinished. It only ends by rejecting, when something it
 * needs is broken. Start it again then: nothing is lost.
 */
export async function runCoordinator(options: CoordinatorOptions): Promise<never> {
  const { store, queue, state, storage, build } = options;
  let active: { sessionId: string; runner: JobRunner; cancel(): void } | undefined;
  let wake = () => {};
  let fail!: (error: unknown) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {});

  const runnerOf = (sessionId: string) =>
    active?.sessionId === sessionId ? active.runner : undefined;

  async function saveVerdict(
    sessionId: string,
    jobId: string,
    outcome: JobOutcome,
    source: Source,
  ): Promise<void> {
    const saved = await store.saveVerdict(jobId, outcome, source);
    if (!saved) return; // A repeat, which must change nothing.
    runnerOf(sessionId)?.verdict(saved);
    // A dead job or a slow machine says nothing about the messages.
    if (source === "replay" && !outcome.timedOut) await state.cacheVerdict(saved.hash, outcome);
  }

  await store.createTables();

  await queue.consume(
    QUEUES.results,
    RESULTS_AT_ONCE,
    validated(parseJobResult, async (result) => {
      const { sessionId, jobId, attemptId } = result;
      if (result.type === "started") await store.startAttempt(sessionId, result);
      else await store.endAttempt(attemptId, result.type);
      if (result.type === "finished")
        await saveVerdict(sessionId, jobId, result.outcome, "replay");
      runnerOf(sessionId)?.activity();
    }),
  );

  await queue.consume(
    QUEUES.dead,
    1,
    validated(parseJob, async ({ sessionId, jobId }) => {
      console.error(`${jobId} failed too often and is now a dead letter`);
      const reason = "The replay failed too often for reasons outside the recording";
      const outcome = { verdict: "UNRESOLVED", reason, handled: 0, timedOut: false, durationMs: 0 };
      await saveVerdict(sessionId, jobId, outcome as JobOutcome, "infrastructure");
    }),
  );

  await queue.consume(
    QUEUES.commands,
    1,
    validated(parseCommand, async (command) => {
      if (command.type === "start") {
        await store.addSession(command);
        wake();
      } else {
        await store.requestCancel(command.sessionId);
        if (active?.sessionId === command.sessionId) active.cancel();
      }
    }),
  );

  async function runSession({ sessionId }: Session): Promise<void> {
    const lock = await state.lock(sessionId);
    const cancelled = new AbortController();
    const cancel = () => cancelled.abort(new UserCancelled("Cancelled by the user"));
    let runner: JobRunner | undefined;
    let timer: NodeJS.Timeout | undefined;
    const report = (progress: Progress) => void state.publishProgress(sessionId, progress);
    const end = async (status: Status, details: Parameters<Store["endSession"]>[2]) => {
      await runner?.cancelUnfinished();
      await store.endSession(sessionId, status, details);
      report({ type: "status", status });
      console.log(`${sessionId} ${status}${details.reason ? `: ${details.reason}` : ""}`);
    };

    try {
      // It may have ended, or been cancelled, while we waited for the lock.
      const session = await store.session(sessionId);
      if (!session || isFinal(session.status)) return;
      if (session.build !== null && session.build !== build)
        throw new SessionError("The code changed while the session was running. Start a new one");
      console.log(`${sessionId} ${session.build === null ? "started" : "resumed"}`);
      await store.startSession(sessionId, build);

      const { deliveries, hash } = await load(storage, session.recordingUri);
      runner = new JobRunner(
        { ...session, recordingHash: hash, build, signal: cancelled.signal },
        {
          loadReplays: () => store.replays(sessionId),
          addReplay: (replay) => store.addReplay(sessionId, replay),
          markPublished: (jobId) => store.markPublished(jobId),
          publishJob: (job) => queue.publish(QUEUES.jobs, job),
          waitingJobs: () => queue.waiting(QUEUES.jobs),
          cachedVerdict: (key) => state.cachedVerdict(key),
          cancelAbove: (round, index) => state.cancelAbove(sessionId, round, index),
          lockHeld: () => lock.held(),
          onVerdict: ({ phase, round, messageCount, verdict }: SavedReplay) =>
            report({
              type: "verdict",
              phase,
              round,
              messages: messageCount,
              verdict: verdict!.outcome.verdict,
            }),
        },
      );
      active = { sessionId, runner, cancel };
      await runner.load();

      const checkUp = async () => {
        if ((await store.session(sessionId))?.cancelRequested) cancel();
        await runner!.checkUp();
      };
      await checkUp();
      timer = setInterval(() => checkUp().catch(fail), CHECK_UP_MS);

      const result = await shrink({
        recording: deliveries,
        slice: session.slice,
        replay: runner.replay,
        onStatus: async (status) => {
          cancelled.signal.throwIfAborted();
          await store.setStatus(sessionId, status);
          report({ type: "status", status });
        },
        onRemaining: async (seqs, violation) => {
          await store.setRemaining(sessionId, seqs, violation);
          report({ type: "remaining", messages: seqs.length });
        },
      });
      cancelled.signal.throwIfAborted();
      await lock.held();
      if (result.status !== "DONE") return await end(result.status, result);
      const { seqs, violation, states, notes } = result;
      const messages = deliveries.filter(({ seq }) => seqs.includes(seq));
      await end("DONE", { result: { violation, notes, messages, states } });
    } catch (error) {
      if (error instanceof UserCancelled) await end("CANCELLED", { reason: error.message });
      else if (error instanceof SessionError) await end("ERROR", { reason: error.message });
      else throw error;
    } finally {
      clearInterval(timer);
      active = undefined;
      await lock.release();
    }
  }

  async function runSessions(): Promise<never> {
    for (;;) {
      const woken = new Promise<void>((resolve) => (wake = resolve));
      const session = await store.nextSession();
      await (session ? runSession(session) : woken);
    }
  }

  await options.onReady?.();
  console.log("coordinator ready");
  return Promise.race([runSessions(), failed, queue.failed, store.failed]);
}

/** Drops messages that are not valid, since delivering them again cannot help. */
function validated<T>(parse: (body: unknown) => T, handle: (message: T) => Promise<void>) {
  return async (body: unknown): Promise<Decision> => {
    let message: T;
    try {
      message = parse(body);
    } catch (error) {
      console.error(`Ignoring an invalid message: ${error}`);
      return "ack";
    }
    await handle(message);
    return "ack";
  };
}

async function load(
  storage: RecordingStorage,
  uri: string,
): Promise<{ deliveries: CapturedDelivery[]; hash: string }> {
  try {
    const deliveries = await readRecording(storage, uri);
    // The contents, so that a copy of a recording has the same cached verdicts.
    const hash = createHash("sha256").update(JSON.stringify(deliveries)).digest("hex");
    return { deliveries, hash };
  } catch (error) {
    throw new SessionError(`Cannot read the recording: ${(error as Error).message}`);
  }
}
