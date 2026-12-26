import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { APP_NAMESPACE, kubectl, SANDBOX_NAMESPACE, startKubectl } from "./cluster.js";

/** Follows the workers, to know how many there were at any moment. */
export class WorkerWatch {
  readonly #active = new Set<string>();
  #child: ReturnType<typeof startKubectl> | undefined;
  #stopped = false;
  #most = 0;

  start(): void {
    this.#child = startKubectl([
      "get", "pods", "-n", SANDBOX_NAMESPACE, "--watch", "--output-watch-events", "-o", "json",
    ]);
    this.#active.clear(); // The watch begins with all pods that exist.
    // One event on each line, unlike kubectl's other JSON.
    createInterface({ input: this.#child.stdout }).on("line", (line) =>
      this.handle(JSON.parse(line)),
    );
    this.#child.on("close", () => {
      if (!this.#stopped) setTimeout(() => this.#stopped || this.start(), 500);
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#child?.kill();
  }

  /** Pods that wait to start, run, or are being removed. */
  get active(): string[] {
    return [...this.#active];
  }

  /** The most workers at one time since this was last asked. */
  takeMost(): number {
    const most = this.#most;
    this.#most = this.#active.size;
    return most;
  }

  handle(event: {
    type: string;
    object: { metadata: { name: string }; status: { phase: string } };
  }): void {
    const { name } = event.object.metadata;
    const ended = ["Succeeded", "Failed"].includes(event.object.status.phase);
    if (event.type === "DELETED" || ended) this.#active.delete(name);
    else this.#active.add(name);
    this.#most = Math.max(this.#most, this.#active.size);
  }
}

export interface Attempt {
  jobId: string;
  /** The name of the worker's pod. */
  worker: string;
  startedAt: string;
  ending: "finished" | "cancelled" | "returned" | null;
}

export interface Search {
  status: string;
  result: unknown;
  /** How many jobs have a verdict. */
  finished: number;
  replays: number;
  /** The candidate that won each round. */
  winners: string[];
  /** Verdicts that were made up because a job failed too often. */
  deadJobs: number;
  attempts: Attempt[];
  /** From the start of the search, with starting the workers. */
  totalSeconds: number;
  /** From the first replay. */
  replaySeconds: number;
}

/** Reads what the coordinator stored about a search. */
export async function readSearch(sessionId: string): Promise<Search> {
  if (!/^ses_[0-9a-f-]+$/.test(sessionId)) throw new Error(`Not a session: ${sessionId}`);
  const [found] = await query<{
    status: string;
    result: unknown;
    started: string;
    ended: string;
    replays: { round: number; index: number; hash: string; verdict: string | null; source: string }[];
    attempts: Attempt[];
  }>(`
    SELECT status, result, started_at AS started, ended_at AS ended,
      (SELECT coalesce(json_agg(json_build_object('round', round, 'index', candidate_index,
         'hash', hash, 'verdict', outcome->>'verdict', 'source', source)
         ORDER BY round, candidate_index), '[]')
       FROM replays WHERE session_id = s.id) AS replays,
      (SELECT coalesce(json_agg(json_build_object('jobId', job_id, 'worker', worker,
         'startedAt', started_at, 'ending', ending) ORDER BY started_at), '[]')
       FROM attempts WHERE session_id = s.id) AS attempts
    FROM sessions s WHERE id = '${sessionId}'`);
  if (!found) throw new Error(`${sessionId} is not in the database`);
  const { status, result, replays, attempts } = found;
  const winners = new Map<number, string>();
  for (const { round, index, hash, verdict } of replays)
    if (verdict === "FAIL" && !winners.has(round)) winners.set(round, `${round}.${index}.${hash}`);
  const secondsUntilEnd = (from: string | undefined) =>
    from && found.ended ? (Date.parse(found.ended) - Date.parse(from)) / 1000 : NaN;
  return {
    status,
    result,
    winners: [...winners.values()],
    finished: replays.filter(({ verdict }) => verdict).length,
    replays: attempts.filter(({ ending }) => ending === "finished").length,
    deadJobs: replays.filter(({ source }) => source === "infrastructure").length,
    attempts,
    totalSeconds: secondsUntilEnd(found.started),
    replaySeconds: secondsUntilEnd(attempts[0]?.startedAt),
  };
}

async function query<Row>(sql: string): Promise<Row[]> {
  const output = await kubectl([
    "exec", "-n", APP_NAMESPACE, "postgres-0", "-c", "postgres", "--",
    "psql", "-U", "rewind", "-d", "rewind", "-v", "ON_ERROR_STOP=1", "-tAc",
    `SELECT coalesce(json_agg(t), '[]') FROM (${sql}) t`,
  ]);
  return JSON.parse(output) as Row[];
}

/** How many messages are in each queue, including those being handled. */
export async function queueLengths(): Promise<Record<string, number>> {
  const output = await kubectl([
    "exec", "-n", APP_NAMESPACE, "rabbitmq-0", "--",
    "rabbitmqctl", "-q", "list_queues", "name", "messages", "--formatter", "json",
  ]);
  const queues = JSON.parse(output) as { name: string; messages: number }[];
  return Object.fromEntries(queues.map(({ name, messages }) => [name, messages]));
}

/** Runs a script in a container, with data that must not be in a command line. */
export async function runInside(
  pod: string,
  container: string,
  script: string,
  input: unknown,
): Promise<unknown> {
  const prelude = "const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));";
  const args = ["exec", "-i", "-n", SANDBOX_NAMESPACE, pod, "-c", container, "--"];
  const output = await kubectl([...args, "node", "-e", prelude + script], {
    input: JSON.stringify(input),
  });
  return JSON.parse(output);
}

export interface Reachable {
  /** False if a name was not found, so that this is not taken for a blocked address. */
  resolved: boolean;
  connected: boolean;
}

/** Tries to connect from inside a pod to every "host:port". */
export async function reachableFrom(
  pod: string,
  targets: readonly string[],
): Promise<Record<string, Reachable>> {
  const script = `
    const net = require("net"), dns = require("dns/promises");
    Promise.all(input.map(async (target) => {
      const [host, port] = target.split(":");
      const address = await dns.lookup(host, { family: 4 }).then((a) => a.address, () => undefined);
      if (!address) return [target, { resolved: false, connected: false }];
      const connected = await new Promise((resolve) => {
        const socket = net.connect({ host: address, port: Number(port), timeout: 3000 });
        const end = (result) => { socket.destroy(); resolve(result); };
        socket.on("connect", () => end(true));
        socket.on("error", () => end(false));
        socket.on("timeout", () => end(false));
      });
      return [target, { resolved: true, connected }];
    })).then((all) => console.log(JSON.stringify(Object.fromEntries(all))));`;
  return (await runInside(pod, "service", script, targets)) as Record<string, Reachable>;
}

/** Searches a container's processes and files for the texts, by name. */
export async function findInside(
  pod: string,
  container: string,
  secrets: Record<string, string>,
): Promise<{ found: string[]; processes: number; files: number }> {
  const script = `
    const fs = require("fs"), path = require("path");
    const found = new Set(); let processes = 0, files = 0;
    const look = (file) => {
      let content;
      try { content = fs.readFileSync(file); } catch { return false; }
      for (const [name, text] of Object.entries(input))
        if (content.includes(text)) found.add(name);
      return true;
    };
    for (const pid of fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name)))
      if (look("/proc/" + pid + "/environ") | look("/proc/" + pid + "/cmdline")) processes++;
    const walk = (directory) => {
      let entries;
      try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(directory, entry.name);
        if (["/proc", "/sys", "/dev"].includes(full)) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && look(full)) files++;
      }
    };
    walk("/");
    console.log(JSON.stringify({ found: [...found], processes, files }));`;
  return (await runInside(pod, container, script, secrets)) as {
    found: string[];
    processes: number;
    files: number;
  };
}

/** The most memory that each container has used, and its limit, in MB. */
export async function memoryPeaks(
  namespace: string,
): Promise<{ container: string; peak: number; limit: number }[]> {
  const { items } = JSON.parse(await kubectl(["get", "pods", "-n", namespace, "-o", "json"])) as {
    items: {
      metadata: { name: string };
      status: { phase: string };
      spec: { containers: { name: string }[]; initContainers?: { name: string; restartPolicy?: string }[] };
    }[];
  };
  const names = items
    .filter(({ status }) => status.phase === "Running")
    .flatMap(({ metadata, spec }) =>
      [
        ...(spec.initContainers ?? []).filter(({ restartPolicy }) => restartPolicy),
        ...spec.containers,
      ].map(({ name }) => [metadata.name, name] as const),
    );
  const all = await Promise.all(
    names.map(async ([pod, name]) => {
      const text = await kubectl(
        ["exec", "-n", namespace, pod, "-c", name, "--", "cat",
          "/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory.max"],
        { allowFailure: true },
      );
      const [peak = NaN, limit = NaN] = text.trim().split("\n").map((n) => Math.round(Number(n) / 2 ** 20));
      return { container: `${pod.replace(/-[a-z0-9]+-[a-z0-9]{5}$/, "")}/${name}`, peak, limit };
    }),
  );
  return all.filter(({ peak }) => peak > 0); // KEDA's images have no "cat".
}

/** Waits until the function returns something, and returns that. */
export async function until<T>(
  what: string,
  seconds: number,
  poll: () => Promise<T | undefined | false> | T | undefined | false,
): Promise<T> {
  const end = performance.now() + seconds * 1000;
  for (;;) {
    const result = await poll();
    if (result !== undefined && result !== false) return result;
    if (performance.now() > end) throw new Error(`Waited ${seconds} s for ${what}`);
    await sleep(500);
  }
}
