import { z } from "zod";

// What the command line, the coordinator and the workers send each other
// through RabbitMQ. See "RabbitMQ" in the README.

const id = z.string().min(1);
const verdict = z.enum(["FAIL", "PASS", "UNRESOLVED"]);

const violation = z.strictObject({
  /** What is wrong with what, such as `sku:A`. The same bug has the same key. */
  key: id,
  description: z.string(),
});
export type Violation = z.infer<typeof violation>;

const job = z.strictObject({
  jobId: id,
  sessionId: id,
  round: z.int().nonnegative(),
  candidateIndex: z.int().nonnegative(),
  recordingUri: z.string().regex(/^[a-z][a-z0-9+.-]*:\/\//),
  /** The code that must be replayed. A worker with other code refuses the job. */
  build: id,
  seqs: z.array(z.int().nonnegative()).min(1),
  invariant: id,
  /** Only this violation counts as `FAIL`. Null accepts the first one found. */
  expected: id.nullable(),
  timeoutMs: z.int().positive(),
  /** Also report the state after each message. Meant for short candidates. */
  withStates: z.boolean(),
});
export type Job = z.infer<typeof job>;

/** What the invariant looks at, such as a SKU's stock. Null if it does not exist. */
const state = z.record(z.string(), z.number()).nullable();
export type State = z.infer<typeof state>;

const outcome = z.strictObject({
  verdict,
  violation: violation.optional(),
  /** The message that broke the invariant or could not be handled. */
  seq: z.int().nonnegative().optional(),
  reason: z.string().optional(),
  handled: z.int().nonnegative(),
  timedOut: z.boolean(),
  durationMs: z.number().nonnegative(),
  /** One for each handled message, if the job asked for them. */
  states: z.array(state).optional(),
});
export type JobOutcome = z.infer<typeof outcome>;

/** One worker's one try at a job. */
const attempt = { jobId: id, sessionId: id, attemptId: id, worker: id };

const jobResult = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("started"), ...attempt }),
  z.strictObject({ type: z.literal("finished"), ...attempt, outcome }),
  /** Stopped because its verdict was no longer needed. Not a verdict. */
  z.strictObject({ type: z.literal("cancelled"), ...attempt }),
  /** The worker had to stop. Another one gets the job. Not a verdict. */
  z.strictObject({ type: z.literal("returned"), ...attempt }),
]);
export type JobResult = z.infer<typeof jobResult>;

const command = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("start"),
    sessionId: id,
    recordingUri: job.shape.recordingUri,
    invariant: id,
    /** Try the messages that share an entity with the failing one first. */
    slice: z.boolean(),
    /** Use verdicts from earlier sessions. */
    cache: z.boolean(),
  }),
  z.strictObject({ type: z.literal("cancel"), sessionId: id }),
]);
export type Command = z.infer<typeof command>;
export type StartCommand = Extract<Command, { type: "start" }>;

/** These throw a `ZodError` if the value is not valid. */
export const parseJob = (value: unknown): Job => job.parse(value);
export const parseJobResult = (value: unknown): JobResult => jobResult.parse(value) as JobResult;
export const parseCommand = (value: unknown): Command => command.parse(value);
export const parseJobOutcome = (value: unknown): JobOutcome => outcome.parse(value) as JobOutcome;
