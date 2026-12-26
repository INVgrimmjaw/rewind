import { once } from "node:events";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { connectQueue, connectRedis, QUEUES } from "@rewind/queue";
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
  const webDirectory = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const app = createApp({
    store,
    state,
    catalog: new Catalog(env("RECORDINGS_DIRECTORY"), store),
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
  // For the health check in deploy/compose/rewind.yaml.
  await writeFile("/tmp/ready", "");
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
