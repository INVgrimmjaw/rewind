import { connectQueue, connectRedis } from "@rewind/queue";
import { anyReader } from "@rewind/recordings";
import { buildHash, reportReady } from "@rewind/replayer";
import { Store } from "@rewind/store";
import { runCoordinator } from "./coordinator.js";

// The coordinator's process. When anything it needs breaks, it exits and is
// started again: the same path as after a crash. The same goes for SIGTERM, which
// the first process in a container would otherwise ignore.
process.once("SIGTERM", () => process.exit(0));
try {
  const [store, queue, state, build] = await Promise.all([
    Store.connect(env("DATABASE_URL")),
    connectQueue(env("RABBITMQ_URL")),
    connectRedis(env("REDIS_URL")),
    buildHash(),
  ]);
  await runCoordinator({
    store,
    queue,
    state,
    build,
    storage: anyReader(process.env.STORAGE_URL),
    onReady: reportReady,
  });
} catch (error) {
  console.error(error);
  process.exit(1);
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
