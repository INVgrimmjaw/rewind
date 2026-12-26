import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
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
}

const START_TIMEOUT_MS = 20_000;

/**
 * Starts the service in a new process, feeds it the deliveries one at a time
 * and checks the invariant after each one. It throws, without a verdict, if
 * the service cannot start: that says nothing about the deliveries.
 */
export async function drive(options: DriveOptions): Promise<ReplayResult> {
  const { entry, databaseUrl, deliveries, findViolation, timeoutMs } = options;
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
  let handled = 0;
  const finish = (result: Pick<ReplayResult, "verdict" | "reason" | "seq">): ReplayResult => ({
    ...result,
    handled,
    publishedDigest: published.digest("hex"),
  });

  try {
    const url = `http://127.0.0.1:${await portOf(child)}/deliver`;
    const signal = AbortSignal.timeout(timeoutMs);
    for (const delivery of deliveries) {
      const { seq } = delivery;
      try {
        const response = await fetch(url, {
          method: "POST",
          body: JSON.stringify(delivery),
          signal,
        });
        const answer = (await response.json()) as { published?: unknown; error?: string };
        if (!response.ok) return finish({ verdict: "UNRESOLVED", seq, reason: `${answer.error}` });
        published.update(JSON.stringify(answer.published));
      } catch (error) {
        const reason = signal.aborted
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
    await stop(child);
  }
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

async function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGKILL");
  });
}
