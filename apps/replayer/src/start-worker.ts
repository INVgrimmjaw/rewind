import { hostname } from "node:os";
import { connectQueue, connectRedis } from "@rewind/queue";
import { anyReader } from "@rewind/recordings";
import { buildHash } from "./build.js";
import { runWorker, type WorkerOptions } from "./worker.js";

/**
 * Runs a worker process, set up from environment variables. When its connection
 * breaks it exits, so that Docker starts it again.
 */
export async function startWorker(overrides: Pick<WorkerOptions, "replay"> = {}): Promise<never> {
  try {
    const [queue, state, build] = await Promise.all([
      connectQueue(env("RABBITMQ_URL")),
      connectRedis(env("REDIS_URL")),
      buildHash(),
    ]);
    return await runWorker({
      queue,
      state,
      build,
      storage: anyReader(process.env.STORAGE_URL),
      databaseUrls: env("REPLAY_DATABASE_URLS").split(","),
      launcherUrl: process.env.SERVICE_LAUNCHER_URL,
      name: hostname(),
      ...overrides,
    });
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
