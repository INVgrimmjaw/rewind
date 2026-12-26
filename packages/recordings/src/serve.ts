import { once } from "node:events";
import { LocalStorage, serveRecordings } from "./index.js";

// The recordings server's process. It copies the example recordings to its
// volume first, so that a new cluster has something to open.
const directory = env("RECORDINGS_DIRECTORY");
const samples = process.env.SAMPLES_DIRECTORY;
const storage = new LocalStorage(directory);
if (samples)
  for (const { name, uri } of await new LocalStorage(samples).list())
    await storage.write(`sample-${name}`, storage.read(uri));
const server = serveRecordings(storage, env("RECORDINGS_BUCKET"));
server.listen(Number(process.env.PORT ?? 8080));
await once(server, "listening");
console.log("recordings ready");
process.once("SIGTERM", () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
