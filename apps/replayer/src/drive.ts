import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import type { CapturedDelivery } from "@rewind/contracts";

export type Verdict = "FAIL" | "PASS" | "UNRESOLVED";

export interface ReplayResult {
  verdict: Verdict;
  /** Why the verdict is not `PASS`. */
  reason?: string;
  /** The delivery that broke the invariant or could not be handled. */
  seq?: number;
  /** How many deliveries were handled. */
  handled: number;
  /** A hash of everything the service would have published, in order. */
  publishedDigest: string;
  /** The verdict is `UNRESOLVED` only because the time ran out. */
  timedOut: boolean;
}

export interface DriveOptions {
  /** The service's entry file. It must support `REWIND_MODE=replay`. */
  entry: string;
  databaseUrl: string;
  deliveries: readonly CapturedDelivery[];
  /** Describes the violation, or returns undefined while the invariant holds. */
  findViolation(): Promise<string | undefined>;
  /** For all deliveries together. Starting the service is not included. */
  timeoutMs: number;
  /** Stops the replay. `drive` then rejects with the signal's reason. */
  signal?: AbortSignal;
}

const START_TIMEOUT_MS = 20_000;

/**
 * Grows with the number of messages, so that a long recording is not cut off
 * while a short candidate that hangs is still given up on quickly. The rate is
 * about twice what the slowest measured setup needs.
 */
export function defaultTimeoutMs(messageCount: number): number {
  return 30_000 + 100 * messageCount;
}

/**
 * Starts the service in a new process, feeds it the deliveries one at a time
 * and checks the invariant after each one. It throws, without a verdict, if
 * the service cannot start or is killed from outside: that says nothing about
 * the deliveries.
 */
export async function drive(options: DriveOptions): Promise<ReplayResult> {
  const { entry, databaseUrl, deliveries, findViolation, timeoutMs, signal } = options;
  signal?.throwIfAborted();
  const child = spawn(process.execPath, [entry], {
    // Only what the service needs. It gets no Kafka or other credentials.
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      REWIND_MODE: "replay",
      DATABASE_URL: databaseUrl,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const published = createHash("sha256");
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let handled = 0;
  let timedOut = false;
  const finish = (result: Pick<ReplayResult, "verdict" | "reason" | "seq">): ReplayResult => ({
    ...result,
    handled,
    timedOut,
    publishedDigest: published.digest("hex"),
  });

  try {
    const port = await portOf(child);
    const timeout = AbortSignal.timeout(timeoutMs);
    const stopped = signal ? AbortSignal.any([timeout, signal]) : timeout;
    for (const delivery of deliveries) {
      const { seq } = delivery;
      try {
        const { status, answer } = await deliver(delivery, port, agent, stopped);
        if (status !== 200)
          return finish({ verdict: "UNRESOLVED", seq, reason: `${answer.error}` });
        published.update(JSON.stringify(answer.published));
      } catch (error) {
        signal?.throwIfAborted();
        timedOut = timeout.aborted;
        if (!timedOut) await assertNotKilled(child);
        const reason = timedOut
          ? `The replay took longer than ${timeoutMs} ms`
          : `The service stopped responding: ${error}`;
        return finish({ verdict: "UNRESOLVED", seq, reason });
      }
      handled++;
      const violation = await findViolation();
      if (violation) return finish({ verdict: "FAIL", seq, reason: violation });
    }
    return finish({ verdict: "PASS" });
  } finally {
    agent.destroy();
    await stop(child);
  }
}

/** Uses `node:http` because `fetch` was measured at 13 ms per call, against 1 ms. */
function deliver(
  delivery: CapturedDelivery,
  port: number,
  agent: Agent,
  signal: AbortSignal,
): Promise<{ status: number | undefined; answer: { published?: unknown; error?: string } }> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(delivery));
    request(
      {
        host: "127.0.0.1",
        port,
        path: "/deliver",
        method: "POST",
        agent,
        signal,
        headers: { "content-type": "application/json", "content-length": body.length },
      },
      (response) => {
        json(response).then(
          (answer) => resolve({ status: response.statusCode, answer: answer as object }),
          reject,
        );
      },
    )
      .on("error", reject)
      .end(body);
  });
}

/** Waits for the line in which the service says it is ready. */
function portOf(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error(`The service was not ready after ${START_TIMEOUT_MS} ms`)),
      START_TIMEOUT_MS,
    );
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`The service stopped with code ${code} before it was ready\n${stderr}`));
    });
    // Keeps reading after the match, so that a full pipe never blocks the service.
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const port = /^replay ready on port (\d+)$/.exec(line)?.[1];
      if (!port) return;
      clearTimeout(timer);
      resolve(Number(port));
    });
  });
}

/**
 * A service that crashes says something about the deliveries. One that was
 * killed, by an operator or because the machine ran out of memory, does not.
 */
async function assertNotKilled(child: ChildProcess): Promise<void> {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (!exited())
    await Promise.race([once(child, "exit"), sleep(1000, undefined, { ref: false })]);
  if (child.signalCode === "SIGKILL" || child.signalCode === "SIGTERM")
    throw new Error(`The service was killed with ${child.signalCode}`);
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGKILL");
  });
}
