import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { countsOf, Engine } from "@rewind/coordinator";
import { connectQueue, connectRedis, QUEUES } from "@rewind/queue";
import { buildImage } from "@rewind/replayer";
import { isFinal, Store, type Attempt, type SavedReplay, type Session } from "@rewind/store";
import { findFreePorts } from "./stack.js";

// The milestone 4 check. It shrinks a recording whose answer is known, then does
// it again while breaking things. Sessions here never use each other's verdicts,
// except in the check of the cache itself.

const recordings = {
  small: { file: "small.ndjson.gz", messages: 86, seqs: [7, 15, 35, 36], limitMinutes: 10 },
  large: {
    file: "large.ndjson.gz",
    messages: 5088,
    seqs: [365, 2316, 4244, 4245],
    limitMinutes: 90,
  },
};

const { values } = parseArgs({
  options: { full: { type: "boolean", default: false }, only: { type: "string" } },
});
const recording = values.full ? recordings.large : recordings.small;
const run = promisify(execFile);
const docker = (args: string[]) => run("docker", args);

interface Finished {
  session: Session;
  replays: SavedReplay[];
  attempts: Attempt[];
}
interface Row {
  run: string;
  status: string;
  result: string;
  seconds: number;
  replays: number;
  repeats: number;
  cached: number;
  cancelled: number;
  attempts: number;
}

const rows: Row[] = [];
const failures: string[] = [];
let messages: string[] = [];
const started = performance.now();
const { log } = console;
log(`Recording: ${recording.file}, ${recording.messages} messages`);
await buildImage();

/** The uninterrupted run that the others are compared with. */
let baseline: Finished | undefined;

// RabbitMQ is slow to start, so all scenarios share one set of containers. They
// run one after another: side by side they only slow each other down.
const [rabbitmqPort, redisPort, postgresPort, webPort] = await findFreePorts(4);
const engine = new Engine({
  project: "rewind-verify",
  rabbitmqPort: rabbitmqPort!,
  redisPort: redisPort!,
  postgresPort: postgresPort!,
  webPort: webPort!,
  recordingsDirectory: fileURLToPath(new URL("../../../fixtures/recordings", import.meta.url)),
});
try {
  await engine.down({ volumes: true });
  await scenario("4 workers", 4, async (rig) => {
    baseline = await rig.shrink("4 workers", { slice: false });
    const repeated = repeatedJobs(baseline);
    rig.check("every replay ran exactly once", repeated.length === 0, repeated.join(", "));
    messages = baseline.session.result!.messages.map(
      (m) => `seq ${m.seq}  ${m.type}  ${m.messageId}  ${m.entities.join(" ")}`,
    );
  });
  await scenario("1 worker", 1, async (rig) => {
    rig.sameAsBaseline(await rig.shrink("1 worker", { slice: false }));
  });
  await scenario("worker killed", 4, killWorker);
  await scenario("coordinator killed", 4, killCoordinator);
  await scenario("sliced, after a cancelled session", 4, cancelThenSlice);
  await scenario("dead job", 2, deadJob, "tools/demo/dist/faulty-worker.js");
} finally {
  await engine.down({ volumes: true });
}

log("\nRuns");
console.table(rows);
log("Final message set");
for (const message of messages) log(`  ${message}`);
log(`\n${failures.length === 0 ? "PASS" : `FAIL:\n  ${failures.join("\n  ")}`}`);
if (values.only) log(`Only "${values.only}" was run. The rest was SKIPPED`);
log(`Took ${Math.round((performance.now() - started) / 1000)} s`);
process.exitCode = failures.length === 0 ? 0 : 1;

async function killWorker(rig: Rig): Promise<void> {
  const sessionId = await rig.start({ slice: false });
  /** Jobs that were running on a worker when it was killed. */
  const victims: { jobId: string; at: number }[] = [];
  const finishedAtKill = new Map<string, number>();
  let rerun = false;

  // A job that is cancelled before its second delivery proves nothing about
  // reruns. Then another worker is killed.
  for (let kills = 1; kills <= 5 && !rerun; kills++) {
    const target = await rig.midReplay(sessionId);
    if (!target) break;
    await docker(["kill", target.worker]);
    await sleep(500); // For results that were sent before the kill.
    const { replays, attempts } = await rig.read(sessionId);
    const interrupted = attempts.find((a) => a.attemptId === target.attemptId)!;
    log(`     killed worker ${target.worker} while it replayed ${target.jobId}`);
    for (const { jobId, verdict } of replays)
      if (verdict && jobId !== target.jobId)
        finishedAtKill.set(jobId, countOf(attempts, jobId));
    if (interrupted.end === null) {
      victims.push({ jobId: target.jobId, at: attempts.length });
      rerun = await rig.until(async () => {
        const now = await rig.read(sessionId);
        if (countOf(now.attempts, target.jobId) > 1) return true;
        return now.replays.some((r) => r.round > target.round) ? false : undefined;
      });
    }
    await docker(["start", target.worker]);
  }

  const run = await rig.finish("worker killed", sessionId);
  rig.sameAsBaseline(run);
  rig.check("an interrupted replay was run again", rerun, victims.map((v) => v.jobId).join(", "));
  rig.onlyInFlightRepeated(run, finishedAtKill, victims.map((v) => v.jobId));
}

async function killCoordinator(rig: Rig): Promise<void> {
  const sessionId = await rig.start({ slice: false });
  await rig.midReplay(sessionId);
  const before = await rig.read(sessionId);
  await engine.compose(["kill", "coordinator", "postgres"]);
  log("     killed the coordinator and its database");
  await rig.disconnect();
  await sleep(3_000); // The workers go on, and their results wait in RabbitMQ.
  await engine.compose(["start", "--wait", "postgres", "coordinator"]);

  const run = await rig.finish("coordinator killed", sessionId);
  const logs = await engine.compose(["logs", "--no-log-prefix", "coordinator"]);
  rig.check("the session was resumed", logs.includes(`${sessionId} resumed`));
  rig.sameAsBaseline(run);

  const verdicts = new Map(run.replays.map((r) => [r.jobId, JSON.stringify(r.verdict)]));
  const finished = before.replays.filter((r) => r.verdict);
  rig.check(
    "verdicts from before the kill were reused from disk",
    finished.length > 0 &&
      finished.every((r) => verdicts.get(r.jobId) === JSON.stringify(r.verdict)),
    `${finished.length} verdicts, unchanged`,
  );
  const inFlight = before.replays
    .filter((r) => !r.verdict && countOf(before.attempts, r.jobId) > 0)
    .map((r) => r.jobId);
  const counts = new Map(finished.map((r) => [r.jobId, countOf(before.attempts, r.jobId)]));
  rig.onlyInFlightRepeated(run, counts, inFlight);
}

async function cancelThenSlice(rig: Rig): Promise<void> {
  // Always the large recording. Replays of the small one are over before a
  // worker looks for a cancellation, which it does once a second.
  const sessionId = await rig.start({ slice: false, file: recordings.large.file });
  await rig.until(async () => (await rig.read(sessionId)).attempts.length > 0 || undefined);
  const asked = performance.now();
  await rig.send({ type: "cancel", sessionId });
  const { session } = await rig.ended(sessionId);
  const took = Math.round(performance.now() - asked);
  rig.check("a cancelled session ends", session.status === "CANCELLED", `after ${took} ms`);
  const idle = await rig.until(async () => {
    const { attempts } = await rig.read(sessionId);
    return attempts.every((a) => a.end !== null) || undefined;
  }, 15_000);
  const { attempts } = await rig.read(sessionId);
  rig.check(
    "its replays stopped",
    idle && attempts.every((a) => a.end === "cancelled"),
    attempts.map((a) => a.end).join(", "),
  );

  const run = await rig.shrink("sliced", { slice: true });
  rig.check("the slice was used", run.replays.some((r) => r.phase === "slice"));
}

async function deadJob(rig: Rig): Promise<void> {
  // Otherwise the scenarios before this one could answer the candidate.
  await engine.compose(["exec", "-T", "redis", "redis-cli", "FLUSHALL"]);
  const run = await rig.shrink("dead job", { slice: true, cache: true });
  const dead = run.replays.find((r) => r.round === 3 && r.index === 1);
  const logs = await engine.compose(["logs", "--no-log-prefix", "coordinator"]);
  rig.check(
    `the job reached ${QUEUES.dead}`,
    dead !== undefined && logs.includes(`${dead.jobId} failed too often and is now a dead letter`),
    `after ${countOf(run.attempts, dead?.jobId ?? "")} attempts`,
  );
  rig.check(
    "it is marked as infrastructure, and the user is told",
    dead?.verdict?.source === "infrastructure" && run.session.result!.notes.length === 1,
    run.session.result!.notes[0],
  );
  if (!dead) return;

  const state = await connectRedis(engine.urls.redis);
  const cached = async (r: SavedReplay) => (await state.cachedVerdict(r.hash)) !== undefined;
  const others = run.replays.filter((r) => r.verdict?.source === "replay");
  const othersCached = (await Promise.all(others.map(cached))).every(Boolean);
  rig.check("its verdict is not in the cache, all others are", !(await cached(dead)) && othersCached);
  state.close();

  // With healthy workers, a new session must replay only that candidate.
  await engine.up(2);
  const again = await rig.shrink("dead job, new session", { slice: true, cache: true });
  const searched = again.replays.filter((r) => r.phase !== "confirm" && r.phase !== "verify");
  const replayed = searched.filter((r) => r.verdict?.source === "replay").map((r) => r.hash);
  rig.check(
    "a new session replays that candidate and takes the others from the cache",
    replayed.join() === dead.hash && searched.some((r) => r.verdict?.source === "cache"),
    `${replayed.length} replayed`,
  );
}

type Rig = Awaited<ReturnType<typeof createRig>>;

async function scenario(
  name: string,
  workers: number,
  work: (rig: Rig) => Promise<void>,
  workerEntry?: string,
): Promise<void> {
  if (values.only && !["4 workers", values.only].includes(name)) return;
  const rig = createRig(name);
  const failedBefore = failures.length;
  log(`--   ${name}: starting`);
  try {
    await engine.up(workers, workerEntry);
    await work(rig);
  } catch (error) {
    rig.check("finished without an error", false, String(error));
    console.error(error);
  } finally {
    if (failures.length > failedBefore) {
      const logs = ["logs", "--timestamps", "--tail", "40", "coordinator", "worker"];
      console.error(await engine.compose(logs).catch(String));
    }
    await rig.disconnect();
  }
}

function createRig(name: string) {
  let store: Store | undefined;
  const connected = async () => (store ??= await Store.connect(engine.urls.postgres));

  const rig = {
    check(what: string, ok: boolean, detail = ""): void {
      log(`${ok ? "ok  " : "BAD "} ${name}: ${what}${detail && `: ${detail}`}`);
      if (!ok) failures.push(`${name}: ${what}`);
    },

    async disconnect(): Promise<void> {
      const old = store;
      store = undefined;
      await old?.close().catch(() => {});
    },

    async send(command: object): Promise<void> {
      const queue = await connectQueue(engine.urls.rabbitmq);
      await queue.publish(QUEUES.commands, command);
      await queue.close();
    },

    async start({
      slice,
      cache = false,
      file = recording.file,
    }: {
      slice: boolean;
      cache?: boolean;
      file?: string;
    }): Promise<string> {
      const sessionId = `ses_${randomUUID()}`;
      await rig.send({
        type: "start",
        sessionId,
        recordingUri: `file:///recordings/${file}`,
        invariant: "stock-not-negative",
        slice,
        cache,
      });
      return sessionId;
    },

    async read(sessionId: string) {
      const db = await connected();
      const session = await db.session(sessionId);
      const [replays, attempts] = [await db.replays(sessionId), await db.attempts(sessionId)];
      return { session, replays, attempts };
    },

    /** Polls until the answer is not undefined. */
    async until(
      ask: () => Promise<boolean | undefined>,
      timeoutMs = recording.limitMinutes * 60_000,
    ): Promise<boolean> {
      const end = performance.now() + timeoutMs;
      while (performance.now() < end) {
        const answer = await ask();
        if (answer !== undefined) return answer;
        await sleep(100);
      }
      return false;
    },

    async ended(sessionId: string): Promise<Finished> {
      let run: Finished | undefined;
      const over = await rig.until(async () => {
        const { session, ...rest } = await rig.read(sessionId);
        if (!session || !isFinal(session.status)) return undefined;
        run = { session, ...rest };
        return true;
      });
      if (!over) throw new Error(`The session hung for ${recording.limitMinutes} minutes`);
      return run!;
    },

    /** Waits for the end, checks the answer and adds a row to the report. */
    async finish(run: string, sessionId: string): Promise<Finished> {
      const finished = await rig.ended(sessionId);
      const { session, replays, attempts } = finished;
      const seqs = session.result?.messages.map((m) => m.seq).join(", ") ?? "none";
      const counts = countsOf(replays, attempts);
      const seconds = (+session.endedAt! - +session.startedAt!) / 1000;
      rows.push({
        run,
        status: session.status,
        result: seqs,
        seconds: Math.round(seconds * 10) / 10,
        replays: counts.replayed,
        repeats: counts.repeated,
        cached: counts.cached,
        cancelled: counts.cancelled,
        attempts: counts.attempts,
      });
      rig.check(
        `${run}: found the expected 4 messages`,
        session.status === "DONE" && seqs === recording.seqs.join(", "),
        `${session.status} [${seqs}] in ${seconds.toFixed(1)} s, ${counts.replayed} replays${session.reason ? `, ${session.reason}` : ""}`,
      );
      if (session.status !== "DONE") throw new Error("There is no result to check");
      return finished;
    },

    async shrink(run: string, options: { slice: boolean; cache?: boolean }): Promise<Finished> {
      return rig.finish(run, await rig.start(options));
    },

    /** Waits for the middle of the search, and a replay that has just begun. */
    async midReplay(sessionId: string) {
      const seen = new Set<string>();
      let found: (Attempt & { round: number }) | undefined;
      await rig.until(async () => {
        const { session, replays, attempts } = await rig.read(sessionId);
        if (session && isFinal(session.status)) return false;
        const searched = replays.filter((r) => r.phase === "shrink" && r.verdict);
        const fresh = attempts.filter((a) => a.end === null && !seen.has(a.attemptId));
        for (const { attemptId } of attempts) seen.add(attemptId);
        const job = replays.find((r) => r.jobId === fresh[0]?.jobId);
        if (searched.length < 8 || job?.phase !== "shrink") return undefined;
        found = { ...fresh[0]!, round: job.round };
        return true;
      });
      return found;
    },

    /** Same messages, and the same winner in every round of the search. */
    sameAsBaseline(run: Finished): void {
      const [a, b] = [baseline && winnersOf(baseline.replays), winnersOf(run.replays)];
      const { session } = run;
      const same = (s: Session | undefined) => JSON.stringify(s?.result);
      rig.check(
        "result and search path are identical to the uninterrupted 4-worker run",
        a?.join() === b.join() && same(baseline?.session) === same(session),
        `${b.length} winning candidates`,
      );
    },

    /**
     * @param finished Jobs with a verdict when something was killed, and how
     *   often each had been started by then.
     * @param inFlight Jobs that were being replayed at that moment.
     */
    onlyInFlightRepeated(run: Finished, finished: Map<string, number>, inFlight: string[]): void {
      const again = [...finished].filter(([id, count]) => countOf(run.attempts, id) !== count);
      rig.check(
        "no finished replay was run again",
        finished.size > 0 && again.length === 0,
        `${finished.size} were finished, ${again.length} ran again`,
      );
      const repeated = repeatedJobs(run);
      rig.check(
        "only replays that were in flight ran twice",
        repeated.every((jobId) => inFlight.includes(jobId)),
        `${inFlight.length} in flight, ${repeated.length} ran twice`,
      );
    },
  };
  return rig;
}

function countOf(attempts: readonly Attempt[], jobId: string): number {
  return attempts.filter((a) => a.jobId === jobId).length;
}

function repeatedJobs({ attempts }: Finished): string[] {
  return [...new Set(attempts.map((a) => a.jobId))].filter((id) => countOf(attempts, id) > 1);
}

/** The lowest failing candidate of each round, which decides the next round. */
function winnersOf(replays: readonly SavedReplay[]): string[] {
  const winners = new Map<number, string>();
  for (const { round, index, hash, verdict } of replays) // Sorted by round and index.
    if (verdict?.outcome.verdict === "FAIL" && !winners.has(round))
      winners.set(round, `${round}.${index}.${hash}`);
  return [...winners.values()];
}
