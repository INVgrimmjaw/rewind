import { expect, it } from "vitest";
import { parseCommand, parseJob, parseJobResult } from "../src/index.js";

const job = {
  jobId: "ses_1.3.0",
  sessionId: "ses_1",
  round: 3,
  candidateIndex: 0,
  recordingUri: "file:///recordings/a.ndjson.gz",
  build: "abc",
  seqs: [12, 57],
  invariant: "stock-not-negative",
  expected: "sku:A",
  timeoutMs: 30_000,
  withStates: false,
};
const attempt = { jobId: "ses_1.3.0", sessionId: "ses_1", attemptId: "a", worker: "w" };
const outcome = { verdict: "PASS", handled: 2, timedOut: false, durationMs: 10 };

it("accepts valid messages unchanged", () => {
  expect(parseJob(job)).toEqual(job);
  for (const result of [
    { type: "started", ...attempt },
    { type: "cancelled", ...attempt },
    { type: "returned", ...attempt },
    { type: "finished", ...attempt, outcome },
  ])
    expect(parseJobResult(result)).toEqual(result);
  const cancel = { type: "cancel", sessionId: "ses_1" };
  expect(parseCommand(cancel)).toEqual(cancel);
});

it.each([
  ["a job without messages", () => parseJob({ ...job, seqs: [] })],
  ["a job with an unknown field", () => parseJob({ ...job, extra: 1 })],
  ["a job with a path instead of a URI", () => parseJob({ ...job, recordingUri: "/etc/passwd" })],
  ["a finished job without an outcome", () => parseJobResult({ type: "finished", ...attempt })],
  [
    "an unknown verdict",
    () =>
      parseJobResult({ type: "finished", ...attempt, outcome: { ...outcome, verdict: "MAYBE" } }),
  ],
  ["an unknown command", () => parseCommand({ type: "pause", sessionId: "ses_1" })],
])("rejects %s", (_, parse) => {
  expect(parse).toThrow();
});
