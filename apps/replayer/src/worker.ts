import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  parseJob,
  type CapturedDelivery,
  type Job,
  type JobOutcome,
  type JobResult,
} from "@rewind/contracts";
import { QUEUES, type Decision, type Queue, type SharedState } from "@rewind/queue";
import { readRecording, type RecordingReader } from "@rewind/recordings";
import { ReplayDatabase } from "./database.js";
import { replayIn, selectSeqs } from "./replay.js";

export type ReplayJob = (job: Job, signal: AbortSignal) => Promise<JobOutcome>;

export interface WorkerOptions {
  queue: Pick<Queue, "publish" | "consume" | "failed">;
  state: Pick<SharedState, "isCancelled">;
  storage: RecordingReader;
  /** The worker claims one of these throwaway databases and keeps it. */
  databaseUrls: readonly string[];
  /** Where to start the service, if not in this container. See launcher.ts. */
  launcherUrl?: string | undefined;
  /** Identifies this worker in the results. */
  name: string;
  /** The code in this image. See `buildHash`. */
  build: string;
  /** For checks that need a replay to go wrong. The last argument is the real one. */
  replay?: (job: Job, signal: AbortSignal, replay: ReplayJob) => Promise<JobOutcome>;
  cancelCheckMs?: number;
  retryDelayMs?: number;
}

class Cancelled extends Error {}

/** Replays jobs, one at a time, until the connection to RabbitMQ breaks. */
export async function runWorker(options: WorkerOptions): Promise<never> {
  const { queue } = options;
  await queue.consume(QUEUES.jobs, 1, createJobHandler(options));
  console.log(`worker ${options.name} ready`);
  return queue.failed;
}

/**
 * Handles one job. It is acknowledged only after RabbitMQ has confirmed the
 * result, so a worker that dies causes a second replay but never a lost one.
 */
export function createJobHandler({
  queue,
  state,
  storage,
  databaseUrls,
  launcherUrl,
  name,
  build,
  cancelCheckMs = 1_000,
  retryDelayMs = 2_000,
  replay = (job, signal, replayJob) => replayJob(job, signal),
}: WorkerOptions): (body: unknown) => Promise<Decision> {
  let database: ReplayDatabase | undefined;
  let recording: { uri: string; deliveries: CapturedDelivery[] } | undefined;

  async function replayJob(job: Job, signal: AbortSignal): Promise<JobOutcome> {
    if (job.build !== build) throw new Error("The job is for other code than this worker has");
    if (recording?.uri !== job.recordingUri)
      recording = {
        uri: job.recordingUri,
        deliveries: await readRecording(storage, job.recordingUri),
      };
    if (!database || database.lost) database = await ReplayDatabase.claim(databaseUrls);

    const started = performance.now();
    const { publishedDigest: _, ...result } = await replayIn(database, {
      deliveries: selectSeqs(recording.deliveries, job.seqs),
      invariant: job.invariant,
      timeoutMs: job.timeoutMs,
      withStates: job.withStates,
      launcherUrl,
      signal,
      ...(job.expected !== null && { expected: job.expected }),
    });
    return { ...result, durationMs: Math.round(performance.now() - started) };
  }

  return async (body) => {
    let job: Job;
    try {
      job = parseJob(body);
    } catch (error) {
      console.error(`Rejecting an invalid job: ${error}`);
      return "reject";
    }
    const { jobId, sessionId, round, candidateIndex } = job;
    const attempt = { jobId, sessionId, attemptId: randomUUID(), worker: name };
    const publish = (result: JobResult) => queue.publish(QUEUES.results, result);
    const isCancelled = () => state.isCancelled(sessionId, round, candidateIndex);

    const stop = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      if (await isCancelled()) throw new Cancelled();
      await publish({ type: "started", ...attempt });
      timer = setInterval(async () => {
        if (await isCancelled()) stop.abort(new Cancelled());
      }, cancelCheckMs);
      const outcome = await replay(job, stop.signal, replayJob);
      await publish({ type: "finished", ...attempt, outcome });
    } catch (error) {
      if (!(error instanceof Cancelled)) {
        // Not a verdict: something other than the messages went wrong. The pause
        // gives it a moment to recover before the next worker tries.
        console.error(`${jobId} could not be replayed: ${error}`);
        await sleep(retryDelayMs);
        return "retry";
      }
      await publish({ type: "cancelled", ...attempt });
    } finally {
      clearInterval(timer);
    }
    return "ack";
  };
}
