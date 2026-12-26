import { setTimeout as sleep } from "node:timers/promises";
import type { Job, JobOutcome, JobResult } from "@rewind/contracts";
import { LocalStorage } from "@rewind/recordings";
import { describe, expect, it } from "vitest";
import type { Decision } from "@rewind/queue";
import { createJobHandler, runWorker, type WorkerOptions } from "../src/worker.js";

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
      consume: async () => ({ stop: async () => {} }),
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

describe("a worker that has to stop", () => {
  const waitForAbort = async (_: Job, signal: AbortSignal) => {
    await sleep(10_000, undefined, { signal }).catch(() => {});
    throw signal.reason;
  };

  it("hands back the job that it is replaying", async () => {
    const stopping = new AbortController();
    const { handle, events } = setUp({ replay: waitForAbort, signal: stopping.signal });
    setTimeout(() => stopping.abort(new Error("stop")), 20);
    await handle(job);
    expect(events).toEqual(["started", "returned", "return"]);
  });

  it("hands back a job that arrives too late, without starting it", async () => {
    const { handle, events } = setUp({
      replay: async () => outcome,
      signal: AbortSignal.abort(new Error("stop")),
    });
    await handle(job);
    expect(events).toEqual(["return"]);
  });

  it("does not count a failure that happens because it stops", async () => {
    const stopping = new AbortController();
    const { handle, events } = setUp({
      signal: stopping.signal,
      replay: async () => {
        stopping.abort(new Error("stop"));
        throw new Error("The connection was closed");
      },
    });
    await handle(job);
    expect(events).toEqual(["started", "returned", "return"]);
  });

  it("keeps a verdict that it already has", async () => {
    const stopping = new AbortController();
    const { handle, events } = setUp({
      signal: stopping.signal,
      replay: async () => {
        stopping.abort(new Error("stop"));
        return outcome;
      },
    });
    await handle(job);
    expect(events).toEqual(["started", "finished", "ack"]);
  });
});

describe("runWorker", () => {
  function start(options: Partial<WorkerOptions>, { jobWhileStarting = false } = {}) {
    const decisions: Decision[] = [];
    let handler!: (body: unknown) => Promise<Decision>;
    let handling: Promise<void> = Promise.resolve();
    let onStop = () => {};
    let ended = false;
    const deliver = () => (handling = handler(job).then((d) => void decisions.push(d)));
    const done = runWorker({
      queue: {
        publish: async () => {},
        consume: async (_queue, _prefetch, handle) => {
          handler = handle;
          if (jobWhileStarting) void deliver();
          await sleep(1);
          return {
            stop: async () => {
              onStop();
              await handling;
            },
          };
        },
        failed: new Promise(() => {}),
      },
      state: { isCancelled: async () => false },
      storage: new LocalStorage("."),
      databaseUrls: [],
      name: "worker-1",
      build: "build",
      replay: async () => outcome,
      ...options,
    }).then(() => void (ended = true));
    return { done, decisions, deliver, ended: () => ended, onStop: (f: () => void) => (onStop = f) };
  }

  it("stops when there was no job for a while", async () => {
    const worker = start({ idleMs: 20 });
    await worker.done;
    expect(worker.decisions).toEqual([]);
  });

  it("does not stop during a job that takes longer than that", async () => {
    const worker = start({
      idleMs: 30,
      replay: async () => {
        await sleep(120);
        return outcome;
      },
    });
    const job = worker.deliver();
    await sleep(90);
    expect(worker.ended()).toBe(false);
    await job;
    await worker.done;
    expect(worker.decisions).toEqual(["ack"]);
  });

  it("starts counting again after every job", async () => {
    const worker = start({ idleMs: 100 });
    for (let i = 0; i < 4; i++) {
      await sleep(50);
      expect(worker.ended()).toBe(false);
      await worker.deliver();
    }
    await worker.done;
    expect(worker.decisions).toHaveLength(4);
  });

  it("does not stop during a job that arrived while it started", async () => {
    let jobEnded = false;
    const worker = start(
      {
        idleMs: 30,
        replay: async () => {
          await sleep(120);
          jobEnded = true;
          return outcome;
        },
      },
      { jobWhileStarting: true },
    );
    let stoppedDuringJob = false;
    worker.onStop(() => (stoppedDuringJob = !jobEnded));
    await worker.done;
    expect(stoppedDuringJob).toBe(false);
  });

  it("counts from the last job, also after one that arrived while it started", async () => {
    const worker = start({ idleMs: 100 }, { jobWhileStarting: true });
    for (let i = 0; i < 4; i++) {
      await sleep(50);
      expect(worker.ended()).toBe(false);
      await worker.deliver();
    }
    await worker.done;
    expect(worker.decisions).toHaveLength(5);
  });

  it("finishes a job that arrives while it stops", async () => {
    const worker = start({ idleMs: 10 });
    worker.onStop(() => void worker.deliver());
    await worker.done;
    expect(worker.decisions).toEqual(["ack"]);
  });

  it("never stops by itself unless told how long to wait", async () => {
    const worker = start({});
    await sleep(60);
    expect(worker.ended()).toBe(false);
  });

  it("stops at once when asked to", async () => {
    const stopping = new AbortController();
    const worker = start({ idleMs: 60_000, signal: stopping.signal });
    await sleep(5);
    stopping.abort(new Error("stop"));
    await worker.done;
  });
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
