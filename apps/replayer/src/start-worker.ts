import { hostname } from "node:os";
import { connectQueue, connectRedis } from "@rewind/queue";
import { anyReader } from "@rewind/recordings";
import { buildHash } from "./build.js";
import { reportReady } from "./health.js";
import { runWorker, type WorkerOptions } from "./worker.js";

/**
 * Runs a worker process, set up from environment variables. When its connection
 * breaks it exits with an error, so that another one is started.
 */
export async function startWorker(overrides: Pick<WorkerOptions, "replay"> = {}): Promise<never> {
  const stopping = new AbortController();
  process.once("SIGTERM", () => stopping.abort(new Error("The worker was asked to stop")));
  try {
    const [queue, state, build] = await Promise.all([
      connectQueue(env("RABBITMQ_URL")),
      connectRedis(env("REDIS_URL")),
      buildHash(),
    ]);
    await reportReady();
    const idleSeconds = process.env.WORKER_IDLE_SECONDS;
    await runWorker({
      queue,
      state,
      build,
      storage: anyReader(process.env.STORAGE_URL),
      databaseUrls: env("REPLAY_DATABASE_URLS").split(","),
      launcherUrl: process.env.SERVICE_LAUNCHER_URL,
      name: hostname(),
      idleMs: idleSeconds ? Number(idleSeconds) * 1000 : undefined,
      signal: stopping.signal,
      ...overrides,
    });
    await queue.close(); // Sends what is still on its way.
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
