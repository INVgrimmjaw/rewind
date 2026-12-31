import type { CapturedDelivery, JobOutcome, StartCommand, State, Violation } from "@rewind/contracts";
import pg from "pg";

/** Where a recording is stored, and what it covers. */
export interface Recording {
  id: string;
  service: string;
  uri: string;
  messageCount: number;
  firstSeq: number;
  lastSeq: number;
  startedAt: string;
  endedAt: string;
}

export type Phase = "confirm" | "shorten" | "slice" | "shrink" | "verify";

/** Where a verdict came from. Only `replay` means that messages were replayed. */
export type Source = "replay" | "repeat" | "cache" | "infrastructure";

/** One job of a session. */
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

export type Status =
  | "QUEUED"
  | "CONFIRMING"
  | "SHRINKING"
  | "VERIFYING"
  | "DONE"
  | "NOT_REPRODUCED"
  | "FLAKY"
  | "CANCELLED"
  | "ERROR";

const FINAL: readonly Status[] = ["DONE", "NOT_REPRODUCED", "FLAKY", "CANCELLED", "ERROR"];
export const isFinal = (status: Status) => FINAL.includes(status);

/** The minimal reproduction. */
export interface SessionResult {
  violation: Violation;
  messages: CapturedDelivery[];
  /** The state after each message. */
  states: State[];
  /** Anything that did not go as planned, for the user. */
  notes: string[];
}

export interface Session extends Omit<StartCommand, "type"> {
  status: Status;
  cancelRequested: boolean;
  /** The code that this session replays. Null until it starts. */
  build: string | null;
  /** What the recording was confirmed to break. Null until then. */
  violation: Violation | null;
  /** The messages that may still matter. Null until the failure is confirmed. */
  remaining: number[] | null;
  result: SessionResult | null;
  /** Why the session ended without a result. */
  reason: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
}

/** One worker's one try at a job. Several for one job mean that it was redelivered. */
export interface Attempt {
  attemptId: string;
  jobId: string;
  worker: string;
  startedAt: Date;
  /** Null if the worker never reported back. */
  end: "finished" | "cancelled" | "returned" | null;
}

// The lock is held until all of it is done, since several processes may start at
// once and "IF NOT EXISTS" alone does not prevent them from colliding.
const schema = `
  SELECT pg_advisory_xact_lock(hashtext('rewind-schema'));
  CREATE TABLE IF NOT EXISTS recordings (
    id            text PRIMARY KEY,
    service       text NOT NULL,
    uri           text NOT NULL,
    message_count integer NOT NULL,
    first_seq     bigint NOT NULL,
    last_seq      bigint NOT NULL,
    started_at    timestamptz NOT NULL,
    ended_at      timestamptz NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id               text PRIMARY KEY,
    recording_uri    text NOT NULL,
    invariant        text NOT NULL,
    slice            boolean NOT NULL,
    cache            boolean NOT NULL,
    status           text NOT NULL DEFAULT 'QUEUED',
    cancel_requested boolean NOT NULL DEFAULT false,
    build            text,
    result           jsonb,
    reason           text,
    created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    started_at       timestamptz,
    ended_at         timestamptz
  );
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS violation jsonb;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remaining jsonb;
  CREATE TABLE IF NOT EXISTS replays (
    job_id          text PRIMARY KEY,
    session_id      text NOT NULL REFERENCES sessions,
    phase           text NOT NULL,
    round           integer NOT NULL,
    candidate_index integer NOT NULL,
    hash            text NOT NULL,
    message_count   integer NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_at    timestamptz,
    outcome         jsonb,
    source          text,
    finished_at     timestamptz
  );
  CREATE INDEX IF NOT EXISTS replays_session ON replays (session_id, round, candidate_index);
  CREATE TABLE IF NOT EXISTS attempts (
    attempt_id text PRIMARY KEY,
    job_id     text NOT NULL,
    session_id text NOT NULL,
    worker     text NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    ended_at   timestamptz,
    ending     text
  );
  CREATE INDEX IF NOT EXISTS attempts_session ON attempts (session_id)`;

interface RecordingRow {
  id: string;
  service: string;
  uri: string;
  message_count: number;
  first_seq: string;
  last_seq: string;
  started_at: Date;
  ended_at: Date;
}

interface SessionRow {
  id: string;
  recording_uri: string;
  invariant: string;
  slice: boolean;
  cache: boolean;
  status: Status;
  cancel_requested: boolean;
  build: string | null;
  violation: Violation | null;
  remaining: number[] | null;
  result: SessionResult | null;
  reason: string | null;
  started_at: Date | null;
  ended_at: Date | null;
}

interface ReplayRow {
  job_id: string;
  phase: SavedReplay["phase"];
  round: number;
  candidate_index: number;
  hash: string;
  message_count: number;
  published_at: Date | null;
  outcome: JobOutcome | null;
  source: Source | null;
}

/** Sessions, their jobs and every verdict, in PostgreSQL. */
export class Store {
  readonly #pool: pg.Pool;
  /** Rejects when the connection breaks. Never resolves. */
  readonly failed: Promise<never>;

  private constructor(pool: pg.Pool) {
    this.#pool = pool;
    this.failed = new Promise((_, reject) => void pool.on("error", reject));
    this.failed.catch(() => {}); // Callers may not be waiting for it yet.
  }

  static async connect(connectionString: string): Promise<Store> {
    // One connection, so that queries run in the order in which they were made.
    const pool = new pg.Pool({ connectionString, max: 1, idleTimeoutMillis: 0 });
    const store = new Store(pool);
    await pool.query("SELECT 1");
    return store;
  }

  async createTables(): Promise<void> {
    await this.#pool.query(schema);
  }

  close(): Promise<void> {
    return this.#pool.end();
  }

  /** Does nothing if the recording is already in the index. */
  async addRecording(recording: Recording): Promise<void> {
    const { id, service, uri, messageCount, firstSeq, lastSeq, startedAt, endedAt } = recording;
    await this.#pool.query(
      `INSERT INTO recordings
         (id, service, uri, message_count, first_seq, last_seq, started_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [id, service, uri, messageCount, firstSeq, lastSeq, startedAt, endedAt],
    );
  }

  /** Newest first. */
  async recordings(): Promise<Recording[]> {
    const { rows } = await this.#pool.query<RecordingRow>(
      "SELECT * FROM recordings ORDER BY started_at DESC, id",
    );
    return rows.map((row) => ({
      id: row.id,
      service: row.service,
      uri: row.uri,
      messageCount: row.message_count,
      firstSeq: Number(row.first_seq), // PostgreSQL's bigint arrives as text.
      lastSeq: Number(row.last_seq),
      startedAt: row.started_at.toISOString(),
      endedAt: row.ended_at.toISOString(),
    }));
  }

  /** Does nothing if the session exists, so a command may arrive twice. */
  async addSession(command: Omit<StartCommand, "type">): Promise<void> {
    const { sessionId, recordingUri, invariant, slice, cache } = command;
    await this.#pool.query(
      `INSERT INTO sessions (id, recording_uri, invariant, slice, cache)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [sessionId, recordingUri, invariant, slice, cache],
    );
  }

  async requestCancel(sessionId: string): Promise<void> {
    await this.#pool.query("UPDATE sessions SET cancel_requested = true WHERE id = $1", [
      sessionId,
    ]);
  }

  async session(sessionId: string): Promise<Session | undefined> {
    const { rows } = await this.#pool.query<SessionRow>(
      "SELECT * FROM sessions WHERE id = $1",
      [sessionId],
    );
    return rows[0] && toSession(rows[0]);
  }

  /** The oldest session that has not ended, whether or not it was started. */
  async nextSession(): Promise<Session | undefined> {
    const { rows } = await this.#pool.query<SessionRow>(
      "SELECT * FROM sessions WHERE status <> ALL ($1) ORDER BY created_at, id LIMIT 1",
      [FINAL],
    );
    return rows[0] && toSession(rows[0]);
  }

  /** Keeps the start time and the build if the session was started before. */
  async startSession(sessionId: string, build: string): Promise<void> {
    await this.#pool.query(
      `UPDATE sessions SET started_at = coalesce(started_at, clock_timestamp()),
                           build = coalesce(build, $2)
       WHERE id = $1`,
      [sessionId, build],
    );
  }

  async setStatus(sessionId: string, status: Status): Promise<void> {
    await this.#pool.query("UPDATE sessions SET status = $2 WHERE id = $1", [sessionId, status]);
  }

  /** Also after a restart, when the search passes through earlier states again. */
  async setRemaining(sessionId: string, remaining: number[], violation: Violation): Promise<void> {
    await this.#pool.query(
      "UPDATE sessions SET remaining = $2, violation = $3 WHERE id = $1",
      [sessionId, JSON.stringify(remaining), JSON.stringify(violation)],
    );
  }

  /** Newest first. */
  async sessions(limit: number): Promise<Session[]> {
    const { rows } = await this.#pool.query<SessionRow>(
      "SELECT * FROM sessions ORDER BY created_at DESC, id LIMIT $1",
      [limit],
    );
    return rows.map(toSession);
  }

  /** How many sessions have not ended, and how many were made within the last hour. */
  async sessionCounts(): Promise<{ unfinished: number; lastHour: number }> {
    const { rows } = await this.#pool.query<{ unfinished: number; lastHour: number }>(
      `SELECT count(*) FILTER (WHERE status <> ALL ($1))::int AS unfinished,
              count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS "lastHour"
       FROM sessions`,
      [FINAL],
    );
    return rows[0]!;
  }

  async endSession(
    sessionId: string,
    status: Status,
    { result, reason }: { result?: SessionResult; reason?: string },
  ): Promise<void> {
    await this.#pool.query(
      `UPDATE sessions SET status = $2, result = $3, reason = $4, ended_at = clock_timestamp()
       WHERE id = $1`,
      [sessionId, status, result ? JSON.stringify(result) : null, reason ?? null],
    );
  }

  async replays(sessionId: string): Promise<SavedReplay[]> {
    const { rows } = await this.#pool.query<ReplayRow>(
      "SELECT * FROM replays WHERE session_id = $1 ORDER BY round, candidate_index",
      [sessionId],
    );
    return rows.map(toReplay);
  }

  async addReplay(sessionId: string, replay: SavedReplay): Promise<void> {
    const { jobId, phase, round, index, hash, messageCount, verdict } = replay;
    await this.#pool.query(
      `INSERT INTO replays (job_id, session_id, phase, round, candidate_index, hash,
                            message_count, outcome, source, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
               CASE WHEN $9::text IS NULL THEN NULL ELSE clock_timestamp() END)
       ON CONFLICT DO NOTHING`,
      [
        jobId,
        sessionId,
        phase,
        round,
        index,
        hash,
        messageCount,
        verdict ? JSON.stringify(verdict.outcome) : null,
        verdict?.source ?? null,
      ],
    );
  }

  async markPublished(jobId: string): Promise<void> {
    await this.#pool.query(
      "UPDATE replays SET published_at = clock_timestamp() WHERE job_id = $1",
      [jobId],
    );
  }

  /** Saves the first verdict of a job. Returns undefined for any later one. */
  async saveVerdict(
    jobId: string,
    outcome: JobOutcome,
    source: Source,
  ): Promise<SavedReplay | undefined> {
    const { rows } = await this.#pool.query<ReplayRow>(
      `UPDATE replays SET outcome = $2, source = $3, finished_at = clock_timestamp()
       WHERE job_id = $1 AND outcome IS NULL RETURNING *`,
      [jobId, JSON.stringify(outcome), source],
    );
    return rows[0] && toReplay(rows[0]);
  }

  async startAttempt(
    sessionId: string,
    { attemptId, jobId, worker }: Pick<Attempt, "attemptId" | "jobId" | "worker">,
  ): Promise<void> {
    await this.#pool.query(
      `INSERT INTO attempts (attempt_id, job_id, session_id, worker)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [attemptId, jobId, sessionId, worker],
    );
  }

  async endAttempt(attemptId: string, ending: NonNullable<Attempt["end"]>): Promise<void> {
    await this.#pool.query(
      "UPDATE attempts SET ended_at = clock_timestamp(), ending = $2 WHERE attempt_id = $1",
      [attemptId, ending],
    );
  }

  async attempts(sessionId: string): Promise<Attempt[]> {
    const { rows } = await this.#pool.query<Attempt>(
      `SELECT attempt_id AS "attemptId", job_id AS "jobId", worker,
              started_at AS "startedAt", ending AS "end"
       FROM attempts WHERE session_id = $1 ORDER BY started_at`,
      [sessionId],
    );
    return rows;
  }
}

function toSession(row: SessionRow): Session {
  return {
    sessionId: row.id,
    recordingUri: row.recording_uri,
    invariant: row.invariant,
    slice: row.slice,
    cache: row.cache,
    status: row.status,
    cancelRequested: row.cancel_requested,
    build: row.build,
    violation: row.violation,
    remaining: row.remaining,
    result: row.result,
    reason: row.reason,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

function toReplay(row: ReplayRow): SavedReplay {
  return {
    jobId: row.job_id,
    phase: row.phase,
    round: row.round,
    index: row.candidate_index,
    hash: row.hash,
    messageCount: row.message_count,
    published: row.published_at !== null,
    ...(row.outcome && row.source && { verdict: { outcome: row.outcome, source: row.source } }),
  };
}
