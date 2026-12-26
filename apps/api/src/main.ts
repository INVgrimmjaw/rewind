import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { connectQueue, connectRedis, QUEUES } from "@rewind/queue";
import { LocalStorage, ObjectStorage } from "@rewind/recordings";
import { invariants } from "@rewind/replayer";
import { Store } from "@rewind/store";
import { createApp } from "./app.js";
import { Catalog } from "./catalog.js";

// The API's process. When its database or queue breaks, it exits and is started
// again. Browsers reconnect by themselves.
try {
  const [store, queue, state] = await Promise.all([
    Store.connect(env("DATABASE_URL")),
    connectQueue(env("RABBITMQ_URL")),
    connectRedis(env("REDIS_URL")),
  ]);
  await store.createTables();
  // A bucket in a cluster, a directory with Docker Compose.
  const bucket = process.env.RECORDINGS_BUCKET;
  const recordings = bucket
    ? new ObjectStorage(env("STORAGE_URL"), bucket)
    : new LocalStorage(env("RECORDINGS_DIRECTORY"));
  const webDirectory = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const app = createApp({
    store,
    state,
    catalog: new Catalog(recordings, store),
    send: (command) => queue.publish(QUEUES.commands, command),
    invariants: Object.entries(invariants).map(([name, { description }]) => ({
      name,
      description,
    })),
    allowedHosts: (process.env.ALLOWED_HOSTS ?? "localhost,127.0.0.1").split(","),
    ...(existsSync(webDirectory) && { webDirectory }),
  });
  const server = app.listen(Number(process.env.PORT ?? 8080));
  await once(server, "listening");
  process.once("SIGTERM", () => {
    server.close(() => process.exit(0));
    // Live progress never ends by itself. Browsers open it again elsewhere.
    setTimeout(() => process.exit(0), 2_000);
  });
  console.log("api ready");
  await Promise.race([queue.failed, store.failed, once(server, "error")]);
} catch (error) {
  console.error(error);
}
process.exit(1);

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
