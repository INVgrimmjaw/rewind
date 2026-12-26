import { fileURLToPath } from "node:url";
import type { CapturedDelivery, State, Violation } from "@rewind/contracts";
import { ReplayDatabase } from "./database.js";
import { defaultTimeoutMs, drive, type ReplayResult } from "./drive.js";
import { invariants } from "./invariants.js";

export interface ReplayOptions {
  deliveries: readonly CapturedDelivery[];
  invariant: string;
  /** A throwaway database, whose name must start with "replay". */
  databaseUrl: string;
  /** Default: see `defaultTimeoutMs`. */
  timeoutMs?: number;
  /**
   * The key of the violation to look for. The replay continues past others, and
   * is `UNRESOLVED` if it finds only those. By default the first one counts.
   */
  expected?: string | undefined;
  /** Also return the state after each message. Needs `expected`. */
  withStates?: boolean;
  /** Stops the replay, which then rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface CheckedReplay extends ReplayResult {
  /** Set if the verdict is `FAIL`. */
  violation?: Violation;
  /** One for each handled message, if they were asked for. */
  states?: State[];
}

/** Resets the throwaway database, replays the deliveries and gives a verdict. */
export async function replayDeliveries({
  databaseUrl,
  ...options
}: ReplayOptions): Promise<CheckedReplay> {
  prepare(options); // Before connecting, so that mistakes are reported first.
  const database = await ReplayDatabase.claim([databaseUrl]);
  try {
    return await replayIn(database, options);
  } finally {
    await database.release();
  }
}

/** The same, in a database that the caller has claimed and keeps. */
export async function replayIn(
  database: ReplayDatabase,
  options: Omit<ReplayOptions, "databaseUrl">,
): Promise<CheckedReplay> {
  const { deliveries, expected, signal } = options;
  const { invariant, entry } = prepare(options);
  const states: State[] = [];
  let violation: Violation | undefined;
  let other: { seq: number; description: string } | undefined;

  await database.reset();
  let handled = 0;
  const driven = await drive({
    entry,
    databaseUrl: database.url,
    deliveries,
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs(deliveries.length),
    ...(signal && { signal }),
    findViolation: async () => {
      const { seq } = deliveries[handled++]!;
      if (options.withStates && expected !== undefined)
        states.push(await invariant.state(database.client, expected));
      const found = await invariant.violations(database.client);
      const description = found.map((v) => v.description).join(", ");
      violation = expected === undefined ? found[0] : found.find((v) => v.key === expected);
      if (violation) return description;
      if (found.length > 0) other ??= { seq, description };
      return undefined;
    },
  });
  const result = { ...driven, ...(options.withStates && { states }) };
  if (result.verdict === "FAIL") return { ...result, violation: violation! };
  // If the database is gone, the service failed because of that. Throws.
  if (result.verdict === "UNRESOLVED") await database.client.query("SELECT 1");
  if (result.verdict === "PASS" && other)
    return {
      ...result,
      verdict: "UNRESOLVED",
      seq: other.seq,
      reason: `Only a different violation: ${other.description}`,
    };
  return result;
}

function prepare(options: Pick<ReplayOptions, "deliveries" | "invariant">) {
  const { deliveries, invariant: name } = options;
  const invariant = Object.hasOwn(invariants, name) ? invariants[name] : undefined;
  if (!invariant)
    throw new Error(`Unknown invariant ${name}. Known: ${Object.keys(invariants).join(", ")}`);
  const service = deliveries[0]?.service;
  if (!service) throw new Error("There are no messages to replay");
  // The image has bundled services, see image.ts. They are not used elsewhere,
  // where a bundle could be older than the code.
  const file = process.env.REWIND_BUNDLED ? "dist/replay/index.js" : "dist/index.js";
  const entry = new URL(`../../../services/${service}/${file}`, import.meta.url);
  return { invariant, entry: fileURLToPath(entry) };
}

/** Keeps the chosen deliveries, always in recorded order. */
export function selectSeqs(
  deliveries: readonly CapturedDelivery[],
  seqs: readonly number[],
): CapturedDelivery[] {
  const wanted = new Set(seqs);
  const selected = deliveries.filter(({ seq }) => wanted.delete(seq));
  if (wanted.size > 0) throw new Error(`Not in the recording: seq ${[...wanted].join(", ")}`);
  return selected;
}
