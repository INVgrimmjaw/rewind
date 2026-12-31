import { once } from "node:events";
import { anyReader, LocalStorage, serveRecordings, storageFrom } from "./index.js";
import type { RecordingSource } from "./index.js";

// The recordings server's process. It offers the files of a volume or of a
// bucket in Cloud Storage. Only this process signs in there: sandboxes, which run
// the service under test, read from here and need neither credentials nor internet.
const storage = storageFrom(process.env);
const samples = process.env.SAMPLES_DIRECTORY;
const server = serveRecordings(await withSamples(), process.env.SERVED_BUCKET ?? "recordings");
server.listen(Number(process.env.PORT ?? 8080));
await once(server, "listening");
console.log("recordings ready");
process.once("SIGTERM", () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});

/** Adds the example recordings, so that a new cluster has something to open. */
async function withSamples(): Promise<RecordingSource> {
  if (!samples) return storage;
  const examples = (await new LocalStorage(samples).list()).map((file) => ({
    ...file,
    name: `sample-${file.name}`,
  }));
  if (process.env.RECORDINGS_BUCKET) {
    // Not copied into the bucket, which deletes files after a while. So this
    // process only has to read there.
    const { read } = anyReader(process.env.STORAGE_URL);
    return { read, list: async () => [...examples, ...(await storage.list())] };
  }
  for (const { name, uri } of examples) await storage.write(name, storage.read(uri));
  return storage;
}
