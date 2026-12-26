import { fileURLToPath } from "node:url";
import type { CapturedDelivery, Violation } from "@rewind/contracts";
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
  /** Stops the replay, which then rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface CheckedReplay extends ReplayResult {
  /** Set if the verdict is `FAIL`. */
  violation?: Violation;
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
  const { check, entry } = prepare(options);
  let violation: Violation | undefined;
  let other: { seq: number; description: string } | undefined;

  await database.reset();
  let handled = 0;
  const result = await drive({
    entry,
    databaseUrl: database.url,
    deliveries,
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs(deliveries.length),
    ...(signal && { signal }),
    findViolation: async () => {
      const { seq } = deliveries[handled++]!;
      const found = await check(database.client);
      const description = found.map((v) => v.description).join(", ");
      violation = expected === undefined ? found[0] : found.find((v) => v.key === expected);
      if (violation) return description;
      if (found.length > 0) other ??= { seq, description };
      return undefined;
    },
  });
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

function prepare({ deliveries, invariant }: Pick<ReplayOptions, "deliveries" | "invariant">) {
  const check = Object.hasOwn(invariants, invariant) ? invariants[invariant] : undefined;
  if (!check)
    throw new Error(`Unknown invariant ${invariant}. Known: ${Object.keys(invariants).join(", ")}`);
  const service = deliveries[0]?.service;
  if (!service) throw new Error("There are no messages to replay");
  // The image has bundled services, see image.ts. They are not used elsewhere,
  // where a bundle could be older than the code.
  const file = process.env.REWIND_BUNDLED ? "dist/replay/index.js" : "dist/index.js";
  const entry = new URL(`../../../services/${service}/${file}`, import.meta.url);
  return { check, entry: fileURLToPath(entry) };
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
