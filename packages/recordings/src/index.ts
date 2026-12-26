import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGunzip, createGzip } from "node:zlib";
import { parseCapturedDelivery, type CapturedDelivery } from "@rewind/contracts";

/** Where recording files live: local disk now, Cloud Storage later. */
export interface RecordingStorage {
  /** Stores a file and returns the URI that `read` accepts. */
  write(name: string, content: Readable): Promise<string>;
  read(uri: string): Readable;
}

export class LocalStorage implements RecordingStorage {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = resolve(directory);
  }

  async write(name: string, content: Readable): Promise<string> {
    await mkdir(this.#directory, { recursive: true });
    const path = join(this.#directory, name);
    const partial = `${path}.partial`;
    try {
      await pipeline(content, createWriteStream(partial));
      // A reader never sees a half-written recording.
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
    return pathToFileURL(path).href;
  }

  read(uri: string): Readable {
    return createReadStream(fileURLToPath(uri));
  }
}

/** Stores deliveries as gzipped JSON, one per line. */
export async function writeRecording(
  storage: RecordingStorage,
  name: string,
  deliveries: AsyncIterable<CapturedDelivery> | Iterable<CapturedDelivery>,
): Promise<string> {
  async function* lines() {
    for await (const delivery of deliveries) yield `${JSON.stringify(delivery)}\n`;
  }
  const source = Readable.from(lines());
  const gzip = createGzip();
  source.on("error", (error) => gzip.destroy(error));
  return storage.write(name, source.pipe(gzip));
}

/** Reads and validates a whole recording: one service, in rising `seq` order. */
export async function readRecording(
  storage: RecordingStorage,
  uri: string,
): Promise<CapturedDelivery[]> {
  const deliveries: CapturedDelivery[] = [];
  const file = storage.read(uri);
  const gunzip = createGunzip();
  file.on("error", (error) => gunzip.destroy(error));
  for await (const line of createInterface({ input: file.pipe(gunzip) })) {
    const delivery = parseCapturedDelivery(JSON.parse(line));
    checkFollows(deliveries.at(-1), delivery);
    deliveries.push(delivery);
  }
  if (deliveries.length === 0) throw new Error(`The recording ${uri} is empty`);
  return deliveries;
}

/** Throws unless `next` can come directly after `previous` in one recording. */
export function checkFollows(
  previous: CapturedDelivery | undefined,
  next: CapturedDelivery,
): void {
  if (!previous) return;
  if (next.service !== previous.service)
    throw new Error(`A recording holds one service, not ${previous.service} and ${next.service}`);
  if (next.seq <= previous.seq)
    throw new Error(`Deliveries are out of order: seq ${next.seq} comes after ${previous.seq}`);
}
