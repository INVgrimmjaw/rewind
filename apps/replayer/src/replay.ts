import { fileURLToPath } from "node:url";
import type { CapturedDelivery } from "@rewind/contracts";
import pg from "pg";
import { defaultTimeoutMs, drive, type ReplayResult } from "./drive.js";
import { invariants } from "./invariants.js";

export interface ReplayOptions {
  deliveries: readonly CapturedDelivery[];
  invariant: string;
  /** A throwaway database, whose name must start with "replay". */
  databaseUrl: string;
  /** Default: see `defaultTimeoutMs`. */
  timeoutMs?: number;
}

/** Resets the throwaway database, replays the deliveries and gives a verdict. */
export async function replayDeliveries({
  deliveries,
  invariant,
  databaseUrl,
  timeoutMs = defaultTimeoutMs(deliveries.length),
}: ReplayOptions): Promise<ReplayResult> {
  const check = Object.hasOwn(invariants, invariant) ? invariants[invariant] : undefined;
  if (!check)
    throw new Error(`Unknown invariant ${invariant}. Known: ${Object.keys(invariants).join(", ")}`);
  const service = deliveries[0]?.service;
  if (!service) throw new Error("There are no messages to replay");

  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    await reset(db);
    return await drive({
      entry: fileURLToPath(new URL(`../../../services/${service}/dist/index.js`, import.meta.url)),
      databaseUrl,
      deliveries,
      findViolation: () => check(db),
      timeoutMs,
    });
  } finally {
    await db.end();
  }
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

/** Leaves the role's own schema empty. Tables from earlier replays are dropped. */
async function reset(db: pg.Client): Promise<void> {
  const { rows } = await db.query<{ name: string; role: string; free: boolean }>(
    `SELECT current_database() AS name, current_user AS role,
            pg_try_advisory_lock(hashtext('rewind-replay')) AS free`,
  );
  const { name, role, free } = rows[0]!;
  if (!name.startsWith("replay"))
    throw new Error(`Refusing to reset ${name}: a throwaway database's name starts with "replay"`);
  if (!free) throw new Error(`Another replay is using the database ${name}`);

  // A service that timed out may still hold a transaction open.
  await db.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()`,
  );
  const schema = pg.escapeIdentifier(role);
  await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
}
