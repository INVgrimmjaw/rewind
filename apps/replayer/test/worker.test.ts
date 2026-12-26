import { setTimeout as sleep } from "node:timers/promises";
import type { Job, JobOutcome, JobResult } from "@rewind/contracts";
import { LocalStorage } from "@rewind/recordings";
import { describe, expect, it } from "vitest";
import { createJobHandler, type WorkerOptions } from "../src/worker.js";

const job: Job = {
  jobId: "ses_1.3.2",
  sessionId: "ses_1",
  round: 3,
  candidateIndex: 2,
  recordingUri: "file:///recordings/missing.ndjson.gz",
  build: "build",
  seqs: [1, 2],
  invariant: "stock-not-negative",
  expected: "sku:A",
  timeoutMs: 1_000,
  withStates: false,
};
const outcome: JobOutcome = { verdict: "PASS", handled: 2, timedOut: false, durationMs: 5 };

function setUp(options: Partial<WorkerOptions> = {}) {
  const events: string[] = [];
  const results: JobResult[] = [];
  let cancelled = false;
  const handle = createJobHandler({
    queue: {
      publish: async (_, body) => {
        await sleep(5); // The time until RabbitMQ confirms.
        results.push(body as JobResult);
        events.push((body as JobResult).type);
      },
      consume: async () => {},
      failed: new Promise(() => {}),
    },
    state: { isCancelled: async () => cancelled },
    storage: new LocalStorage("."),
    databaseUrls: [],
    name: "worker-1",
    build: "build",
    cancelCheckMs: 5,
    retryDelayMs: 1,
    ...options,
  });
  return {
    results,
    events,
    cancel: () => (cancelled = true),
    handle: async (body: unknown) => {
      const decision = await handle(body);
      events.push(decision);
      return decision;
    },
  };
}

it("acknowledges a job only after its result is confirmed", async () => {
  const { handle, events, results } = setUp({ replay: async () => outcome });
  await handle(job);
  expect(events).toEqual(["started", "finished", "ack"]);
  expect(results[1]).toMatchObject({
    type: "finished",
    jobId: job.jobId,
    worker: "worker-1",
    attemptId: results[0]!.attemptId,
    outcome,
  });
});

it("skips a job that is already cancelled", async () => {
  const { handle, cancel, events } = setUp({
    replay: async () => {
      throw new Error("must not run");
    },
  });
  cancel();
  await handle(job);
  expect(events).toEqual(["cancelled", "ack"]);
});

it("stops a replay that is cancelled while it runs", async () => {
  const { handle, cancel, events } = setUp({
    replay: async (_, signal) => {
      await sleep(10_000, undefined, { signal }).catch(() => {});
      throw signal.reason;
    },
  });
  setTimeout(cancel, 20);
  await handle(job);
  expect(events).toEqual(["started", "cancelled", "ack"]);
});

describe("failures that say nothing about the messages", () => {
  it.each([
    ["the replay throws", { replay: () => Promise.reject(new Error("database down")) }, job],
    ["the job is for other code", {}, { ...job, build: "other" }],
    ["the recording cannot be read", {}, job],
  ])("asks for a retry, without a verdict, when %s", async (_, options, body) => {
    const { handle, events } = setUp(options);
    await handle(body);
    expect(events).toEqual(["started", "retry"]);
  });

  it("rejects something that is not a job", async () => {
    const { handle, events } = setUp();
    await handle({ hello: "world" });
    expect(events).toEqual(["reject"]);
  });
});
