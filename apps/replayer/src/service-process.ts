import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const START_TIMEOUT_MS = 20_000;

/** A service in replay mode, which takes deliveries over HTTP on this machine. */
export interface RunningService {
  readonly port: number;
  /** How the service was killed, or undefined if it crashed or still runs. */
  killedBy(): Promise<string | undefined>;
  /** Ends it at once. Does nothing if it already ended. */
  stop(): Promise<void>;
}

/** The compiled entry file of a service in this repository. */
export function entryOf(service: string): string {
  // The image has bundled services, see image.ts. They are not used elsewhere,
  // where a bundle could be older than the code.
  const file = process.env.REWIND_BUNDLED ? "dist/replay/index.js" : "dist/index.js";
  return fileURLToPath(new URL(`../../../services/${service}/${file}`, import.meta.url));
}

/** Starts a service in a new process and waits until it is ready. */
export async function startProcess(entry: string, databaseUrl: string): Promise<RunningService> {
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
  try {
    const port = await portOf(child);
    return { port, killedBy: () => killedBy(child), stop: () => stop(child) };
  } catch (error) {
    await stop(child);
    throw error;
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

async function killedBy(child: ChildProcess): Promise<string | undefined> {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (!exited())
    await Promise.race([once(child, "exit"), sleep(1000, undefined, { ref: false })]);
  const { signalCode } = child;
  return signalCode === "SIGKILL" || signalCode === "SIGTERM" ? signalCode : undefined;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGKILL");
  });
}
