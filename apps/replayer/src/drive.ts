import { createHash } from "node:crypto";
import { Agent, request } from "node:http";
import { json } from "node:stream/consumers";
import type { CapturedDelivery } from "@rewind/contracts";
import { startProcess, type RunningService } from "./service-process.js";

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
  /** Starts the service. By default, in a new process on this machine. */
  start?: (databaseUrl: string) => Promise<RunningService>;
  deliveries: readonly CapturedDelivery[];
  /** Describes the violation, or returns undefined while the invariant holds. */
  findViolation(): Promise<string | undefined>;
  /** For all deliveries together. Starting the service is not included. */
  timeoutMs: number;
  /** Stops the replay. `drive` then rejects with the signal's reason. */
  signal?: AbortSignal;
}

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
  const start = options.start ?? ((url: string) => startProcess(entry, url));
  const service = await start(databaseUrl);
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
    const timeout = AbortSignal.timeout(timeoutMs);
    const stopped = signal ? AbortSignal.any([timeout, signal]) : timeout;
    for (const delivery of deliveries) {
      const { seq } = delivery;
      try {
        const { status, answer } = await deliver(delivery, service.port, agent, stopped);
        if (status !== 200)
          return finish({ verdict: "UNRESOLVED", seq, reason: `${answer.error}` });
        published.update(JSON.stringify(answer.published));
      } catch (error) {
        signal?.throwIfAborted();
        timedOut = timeout.aborted;
        // A service that crashes says something about the deliveries. One that was
        // killed, by an operator or because memory ran out, does not.
        const signalName = timedOut ? undefined : await service.killedBy();
        if (signalName) throw new Error(`The service was killed with ${signalName}`);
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
    await service.stop();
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
