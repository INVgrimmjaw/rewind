import { parseArgs } from "node:util";
import {
  APP_NAMESPACE,
  assertEnoughMemory,
  clusterExists,
  ensureKubeconfig,
  kubectl,
  SANDBOX_NAMESPACE,
  WEB_PORT,
} from "./cluster.js";
import {
  findInside,
  memoryPeaks,
  queueLengths,
  reachableFrom,
  readSearch,
  until,
  WorkerWatch,
  type Search,
} from "./inspect.js";
import { configure, deployAgain, down, up } from "./install.js";
import { hideInWorkflowLog, passwordOf, passwordsInCluster } from "./secrets.js";
import { large, small, WebApp, type Sample } from "./web-app.js";

// The milestone 6 check. It needs a cluster from "npm run k8s:up", and starts
// searches only through the web app, in a real browser.

const IDLE_SECONDS = 60; // The chart's default.
const DELIVERY_LIMIT = 3; // Of rewind.jobs. One more failure makes a dead letter.
const { values } = parseArgs({
  options: {
    browser: { type: "string", default: "chrome" },
    /** Only the first search, to see whether the cluster works at all. */
    smoke: { type: "boolean", default: false },
    /** Only the demo shop, in a cluster that was started with it. */
    demo: { type: "boolean", default: false },
    /** A cluster that was started with --like-google-cloud. */
    "like-google-cloud": { type: "boolean", default: false },
  },
});
const rehearsal = values["like-google-cloud"];
const { log } = console;
const failures: string[] = [];
const started = performance.now();
const seconds = (from: number) => Math.round((performance.now() - from) / 1000);

interface Timing {
  recording: string;
  search: string;
  workers: number;
  replays: number;
  "first replay to end (s)": number;
  "start to end (s)": number;
}
const timings: Timing[] = [];
const peaks: { container: string; peak: number; limit: number }[] = [];

assertEnoughMemory();
await ensureKubeconfig();
hideInWorkflowLog(await passwordsInCluster());
const app = await WebApp.open(values.browser);
const workers = new WorkerWatch();
workers.start();
let limit = 2;
/** What the search of deletePods is compared with. */
let smallBaseline: Search | undefined;
try {
  if (rehearsal) {
    await part("A recording from the demo shop, through a bucket", recordDemo);
    await part("Limits for visitors", limitVisitors);
    await part("The next deployment", deployNextVersion);
  } else if (values.demo) await part("A recording from the demo shop", recordDemo);
  else await part("From zero workers to a result", fromZero);
  if (!values.smoke && !values.demo && !rehearsal) {
    await part("The recording of 5,088 messages, then back to zero", largeThenZero);
    await part("One worker and two", compare);
    await part("Pods deleted during a search", deletePods);
    await part("What a sandbox can reach", reachAndHandBack);
    await part("At the end", atTheEnd);
    await part("A clean install after k8s:down", reinstall);
  }
} catch (error) {
  failures.push(`stopped by an error: ${error}`);
  log(error);
  await app.picture("web-app").catch(() => {});
} finally {
  workers.stop();
  await app.close();
}
if (timings.length > 0) console.table(timings);
if (peaks.length > 0) {
  log("Most memory used, in MB");
  console.table(peaks);
}
log(`\n${failures.length === 0 ? "PASS" : `FAIL:\n  ${failures.join("\n  ")}`}`);
if (values.smoke) log("Only the smoke test was run");
if (values.demo) log("Only the demo shop was checked");
if (rehearsal) log("Only what differs on Google Cloud was checked");
log(`Took ${seconds(started)} s`);
process.exitCode = failures.length === 0 ? 0 : 1;

async function fromZero(): Promise<void> {
  const listed = await app.listed();
  check("both samples are listed", listed.length === 2, listed.join(", "));
  check("no worker runs before there is a job", workers.active.length === 0);
  const pressed = performance.now();
  const id = await app.startSearch(small);
  await until("a worker to start", 90, () => workers.active.length > 0);
  await until("the first replay", 180, async () => (await readSearch(id)).attempts.length > 0);
  log(`       the first replay began ${seconds(pressed)} s after the button was pressed`);
  await expectResult(small);
}

/** Not through the web app, because one person cannot press the button this fast. */
async function limitVisitors(): Promise<void> {
  const post = (path: string, body: object) =>
    fetch(`http://localhost:${WEB_PORT}/api/sessions${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const search = { recordingId: large.id, invariant: "stock-not-negative", slice: false, cache: false };
  const answers = await Promise.all(Array.from({ length: 8 }, () => post("", search)));
  const statuses = answers.map(({ status }) => status).sort().join(" ");
  check("5 searches may wait, and no more", statuses === "201 201 201 201 201 429 429 429", statuses);
  const bodies = await Promise.all(answers.map((answer) => answer.json() as Promise<{ id?: string }>));
  for (const { id } of bodies) if (id) await post(`/${id}/cancel`, {});
  await until("the cancelled searches to end", 120, async () => {
    const answer = await fetch(`http://localhost:${WEB_PORT}/api/sessions`);
    const sessions = (await answer.json()) as { status: string }[];
    return sessions.every(({ status }) => status === "DONE" || status === "CANCELLED");
  });
}

/** A new image gets a new Job for the shop's orders, which must not order again. */
async function deployNextVersion(): Promise<void> {
  const before = await app.listed();
  await deployAgain();
  const job = ["-n", APP_NAMESPACE, "job/shop-orders-once-again"];
  await kubectl(["wait", ...job, "--for=condition=complete", "--timeout=300s"]);
  const output = await kubectl(["logs", ...job, "-c", "orders"]);
  check("the shop does not get its orders twice", output.includes("Nothing to do"), output.trim());
  const after = await app.listed();
  check("the recordings are still there", String(after) === String(before), after.join(", "));
  await app.startSearch(small);
  const { title, seqs } = await app.result(small);
  check("the new version finds the cause", String(seqs) === String(small.seqs), `"${title}"`);
}

/** The chart's Job sends orders through the shop, then records them. */
async function recordDemo(): Promise<void> {
  // Its name also has the version of the image.
  const job = ["-n", APP_NAMESPACE, "-l", "app.kubernetes.io/name=shop-orders-once"];
  await kubectl(["wait", "job", ...job, "--for=condition=complete", "--timeout=300s"]);
  const output = await kubectl(["logs", ...job, "-c", "orders", "--tail=-1"]);
  const [line = "", messages, id = ""] = /^Recorded (\d+) messages as (\S+)\. .*$/m.exec(output) ?? [];
  check("orders went through the shop and were recorded", line !== "", line);
  const listed = await app.listed();
  check("the web app lists the recording", listed.length === 3 && listed.includes(id), listed.join(", "));
  await app.startSearch({ id });
  const { title, seqs, stock } = await app.result(small);
  check(
    "it shrinks to the 4 messages of the planted bug",
    title === `4 of ${messages} messages are enough to break it` && stock === "1 1 0 −1",
    `"${title}": ${seqs.join(", ")}. Stock after each: ${stock}`,
  );
}

async function largeThenZero(): Promise<void> {
  await app.startSearch(large);
  await expectResult(large);
  const ended = performance.now();
  await workersGone(IDLE_SECONDS + 60);
  check("the workers stopped by themselves", true, `${seconds(ended)} s after the search`);
}

/** Every search starts without workers, and does not know earlier verdicts. */
async function compare(): Promise<void> {
  // In this order, so that a runner that gets slower does not favour one side.
  const runs = [
    { sample: small, everything: true },
    { sample: large, everything: false },
    { sample: { ...large, minutes: 20 }, everything: true },
  ].flatMap((search) => [1, 2, 2, 1].map((count) => ({ ...search, count })));
  const baselines = new Map<Sample, Search>();
  for (const { sample, everything, count } of runs) {
    await setWorkers(count, 15);
    const id = await app.startSearch(sample, { everything, reuse: false });
    await expectResult(sample);
    const search = await readSearch(id);
    timings.push({
      recording: sample.id,
      search: everything ? "all messages" : "related messages first",
      workers: count,
      replays: search.replays,
      "first replay to end (s)": Math.round(search.replaySeconds * 10) / 10,
      "start to end (s)": Math.round(search.totalSeconds * 10) / 10,
    });
    const used = new Set(search.attempts.map(({ worker }) => worker)).size;
    check(`${count} worker(s) did the replays`, used === count, `${used}`);
    const baseline = baselines.get(sample);
    if (baseline) expectSame(baseline, search);
    else baselines.set(sample, search);
  }
  smallBaseline = baselines.get(small);
}
async function deletePods(): Promise<void> {
  await setWorkers(2, IDLE_SECONDS);
  const id = await app.startSearch(small, { everything: true, reuse: false });
  await until("some verdicts", 120, async () => (await readSearch(id)).finished >= 5);

  const returned = await interruptWorker(id);
  check("deleting a worker's pod interrupted its replay", returned !== undefined, returned);

  const before = await until("a running replay", 60, async () => {
    const search = await readSearch(id);
    return search.attempts.some(({ ending }) => ending === null) && search;
  });
  await kubectl(["delete", "pod", "-n", APP_NAMESPACE, "-l", "app.kubernetes.io/name=coordinator"]);
  check(
    "the coordinator's pod was deleted in the middle",
    before.status !== "DONE",
    `${before.finished} verdicts, ${before.status}`,
  );
  await expectResult(small);
  const logs = await kubectl(["logs", "-n", APP_NAMESPACE, "deployment/coordinator", "-c", "coordinator"]);
  check("a new coordinator continued the search", logs.includes(`${id} resumed`));
  const search = await readSearch(id);
  expectSame(smallBaseline!, search);
  check("no job was given up", search.deadJobs === 0);
  peaks.push(...(await memoryPeaks(SANDBOX_NAMESPACE)));
}

/** Uses a long search, of all 5,088 messages, that is cancelled at the end. */
async function reachAndHandBack(): Promise<void> {
  await setWorkers(1, IDLE_SECONDS);
  const id = await app.startSearch(large, { everything: true, reuse: false });
  const running = () =>
    until("a running replay", 120, async () => {
      const { attempts } = await readSearch(id);
      return attempts.find(({ ending, worker }) => ending === null && workers.active.includes(worker));
    });
  const pod = (await running()).worker;
  await checkNetwork(pod);
  await checkSecrets(pod);

  log("  One job is handed back more often than it may fail");
  const wanted = DELIVERY_LIMIT + 2;
  const timesReturned = async () => {
    const counts = new Map<string, number>();
    for (const { jobId, ending } of (await readSearch(id)).attempts)
      if (ending === "returned") counts.set(jobId, (counts.get(jobId) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  };
  for (let tries = 0; tries < 2 * wanted && (await timesReturned())[1] < wanted; tries++) {
    await running();
    await interruptWorker(id);
  }
  const [job, times] = await timesReturned();
  check(`a job was handed back ${wanted} times`, times >= wanted, `${job}: ${times}`);
  const next = await until("another worker to take it", 120, async () => {
    const search = await readSearch(id);
    return search.attempts.some((a) => a.jobId === job && a.ending !== "returned") && search;
  });
  const dead = (await queueLengths())["rewind.jobs.dead"];
  check("it is not a dead letter", dead === 0 && next.deadJobs === 0, `${dead} dead letters`);
  await app.cancel();
}

async function checkNetwork(pod: string): Promise<void> {
  const inApp = (name: string) => `${name}.${APP_NAMESPACE}.svc.cluster.local`;
  const allowed = [`${inApp("rabbitmq")}:5672`, `${inApp("redis")}:6379`, `${inApp("recordings")}:8080`];
  const mainDatabase = `${inApp("postgres")}:5432`;
  const internet = ["1.1.1.1:443", "github.com:443"];
  const others = ["kubernetes.default.svc.cluster.local:443", `${inApp("rabbitmq")}:15672`, `${inApp("api")}:80`];
  const forbidden = [...internet, mainDatabase, ...others];
  const connected = (all: Awaited<ReturnType<typeof reachableFrom>>, targets: string[]) =>
    targets.filter((target) => all[target]!.connected);

  const withPolicy = await reachableFrom(pod, [...allowed, ...forbidden]);
  const reached = connected(withPolicy, allowed);
  check("a sandbox reaches RabbitMQ, Redis and recordings", reached.length === 3, reached.join(", "));
  const unknown = forbidden.filter((target) => !withPolicy[target]!.resolved);
  check("it finds the address of everything else", unknown.length === 0, unknown.join(", "));
  const wrong = connected(withPolicy, forbidden);
  check(
    "it cannot connect to the internet, the main PostgreSQL or the Kubernetes API",
    wrong.length === 0,
    wrong.length > 0 ? `reached ${wrong.join(", ")}` : `blocked: ${forbidden.join(", ")}`,
  );

  // Without this, "blocked" could also mean that nothing listens there.
  const policy = ["networkpolicy", "sandbox", "-n", SANDBOX_NAMESPACE];
  const saved = JSON.parse(await kubectl(["get", ...policy, "-o", "json"])) as {
    metadata: Record<string, unknown>;
  };
  for (const field of ["uid", "resourceVersion", "creationTimestamp", "generation", "managedFields"])
    delete saved.metadata[field];
  await kubectl(["delete", ...policy]);
  try {
    const open = await until("the network without the policy", 60, async () => {
      const all = await reachableFrom(pod, forbidden);
      return connected(all, forbidden).length === forbidden.length && forbidden;
    }).catch(async () => connected(await reachableFrom(pod, forbidden), forbidden));
    check(
      "without the policy, the same pod reaches all of them",
      open.length === forbidden.length,
      open.join(", "),
    );
  } finally {
    await kubectl(["apply", "-f", "-"], { input: JSON.stringify(saved) });
  }
  const blocked = await until("the policy to work again", 60, async () => {
    const all = await reachableFrom(pod, [...allowed, ...forbidden]);
    return connected(all, forbidden).length === 0 && connected(all, allowed).length === 3;
  }).catch(() => false);
  check("with the policy back, they are blocked again", blocked);
}

async function checkSecrets(pod: string): Promise<void> {
  const secrets = {
    "main PostgreSQL": await passwordOf(APP_NAMESPACE, "rewind-postgres"),
    RabbitMQ: await passwordOf(SANDBOX_NAMESPACE, "rewind-rabbitmq"),
    Redis: await passwordOf(SANDBOX_NAMESPACE, "rewind-redis"),
    "queue monitor": await passwordOf(SANDBOX_NAMESPACE, "rewind-queue-monitor"),
  };
  const service = await findInside(pod, "service", secrets);
  check(
    "the service under test sees no shared password",
    service.found.length === 0 && service.processes > 0 && service.files > 1000,
    `${service.processes} processes and ${service.files} files searched, found: ${service.found.join(", ") || "none"}`,
  );
  // Shows that the search works, and that the replayer has no more than it needs.
  const replayer = await findInside(pod, "replayer", secrets);
  check(
    "the replayer has those of RabbitMQ and Redis only",
    replayer.found.sort().join() === "RabbitMQ,Redis",
    replayer.found.join(", "),
  );
}

async function atTheEnd(): Promise<void> {
  await workersGone(IDLE_SECONDS + 60);
  const lengths = await until("empty queues", 30, async () => {
    const found = await queueLengths();
    return Object.values(found).every((length) => length === 0) && found;
  }).catch(queueLengths);
  check(
    "every queue is empty, also that of dead letters",
    "rewind.jobs.dead" in lengths && Object.values(lengths).every((length) => length === 0),
    Object.entries(lengths).map(([name, length]) => `${name} ${length}`).join(", "),
  );
  peaks.push(...(await memoryPeaks(APP_NAMESPACE)), ...(await memoryPeaks("keda")));
}

async function reinstall(): Promise<void> {
  workers.stop();
  await down();
  check("the cluster is gone", !(await clusterExists()));
  await up();
  const listed = await app.listed();
  const fresh = await app.page.getByText("Not checked yet").count();
  check("nothing is left of the earlier searches", listed.length === 2 && fresh === 2);
  await app.startSearch(small);
  await expectResult(small);
}

/** Only between searches, when no worker runs, so that every search starts equal. */
async function setWorkers(max: number, idleSeconds: number): Promise<void> {
  await workersGone(IDLE_SECONDS + 60);
  checkLimit();
  limit = max;
  await configure({ "workers.max": max, "workers.idleSeconds": idleSeconds });
}

function workersGone(within: number): Promise<true> {
  return until("the workers to stop", within, () => workers.active.length === 0 || undefined);
}

function checkLimit(): void {
  const most = workers.takeMost();
  check(`there were never more than ${limit} worker(s)`, most <= limit, `at most ${most}`);
}

/** Deletes the pod of a worker during a replay, and returns what it gave back. */
async function interruptWorker(sessionId: string): Promise<string | undefined> {
  for (let tries = 0; tries < 5; tries++) {
    const { worker } = await until("a running replay", 120, async () =>
      (await readSearch(sessionId)).attempts.findLast(
        ({ ending, worker }) => ending === null && workers.active.includes(worker),
      ),
    );
    await kubectl(["delete", "pod", worker, "-n", SANDBOX_NAMESPACE, "--wait=false"]);
    await until("the worker to stop", 40, () => !workers.active.includes(worker));
    const { attempts } = await readSearch(sessionId);
    const returned = attempts.find((a) => a.worker === worker && a.ending === "returned");
    // Otherwise it was between two replays.
    if (returned) return `${worker} gave back ${returned.jobId}`;
  }
  return undefined;
}

async function expectResult(sample: Sample): Promise<void> {
  const from = performance.now();
  const { title, seqs, stock } = await app.result(sample);
  const wanted = `${sample.seqs.length} of ${sample.total.toLocaleString("en")} messages are enough to break it`;
  check(
    `the web app shows the ${sample.seqs.length} expected messages of ${sample.id}`,
    title === wanted && String(seqs) === String(sample.seqs) && stock === "1 1 0 −1",
    `"${title}": ${seqs.join(", ")}. Stock after each: ${stock}. After ${seconds(from)} s`,
  );
}

function expectSame(a: Search, b: Search): void {
  check(
    "same messages, and the same winning candidate in every round",
    JSON.stringify(a.result) === JSON.stringify(b.result) &&
      a.winners.length > 0 &&
      a.winners.join() === b.winners.join(),
    `${b.winners.length} rounds with a winner`,
  );
}

async function part(name: string, run: () => Promise<void>): Promise<void> {
  const from = performance.now();
  log(`\n${name}`);
  await run();
  if (run !== reinstall) checkLimit();
  log(`  (${seconds(from)} s)`);
}

function check(what: string, ok: boolean, detail = ""): void {
  log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail && `: ${detail}`}`);
  if (!ok) failures.push(what);
}
