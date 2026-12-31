import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGunzip, createGzip } from "node:zlib";
import { parseCapturedDelivery, type CapturedDelivery } from "@rewind/contracts";
import { ObjectStorage } from "./object-storage.js";

export { GOOGLE_STORAGE, googleSignIn } from "./google.js";
export { ObjectStorage } from "./object-storage.js";
export { serveRecordings } from "./server.js";

/** Opens a stored file by its URI. */
export interface RecordingReader {
  read(uri: string): Readable;
}

export interface StoredFile {
  name: string;
  /** What `read` accepts. */
  uri: string;
  /** Differs after the file was replaced. */
  version: string;
}

/** A place with files, such as a directory or a bucket. */
export interface RecordingSource extends RecordingReader {
  list(): Promise<StoredFile[]>;
}

/** Where new recordings go. */
export interface RecordingStorage extends RecordingReader {
  /** Stores a file and returns the URI that `read` accepts. */
  write(name: string, content: Readable): Promise<string>;
}

/** Reads every kind of URI: file:// from disk, gs:// from the object storage at `storageUrl`. */
export function anyReader(storageUrl: string | undefined): RecordingReader {
  return {
    read(uri) {
      if (!uri.startsWith("gs://")) return new LocalStorage(".").read(uri);
      if (!storageUrl) throw new Error(`Set the STORAGE_URL environment variable to read ${uri}`);
      return new ObjectStorage(storageUrl, "").read(uri);
    },
  };
}

/**
 * Where a process finds or puts recordings: the bucket RECORDINGS_BUCKET at
 * STORAGE_URL if it is set, or else the directory RECORDINGS_DIRECTORY.
 */
export function storageFrom(env: NodeJS.ProcessEnv): RecordingSource & RecordingStorage {
  const { RECORDINGS_BUCKET: bucket, STORAGE_URL: url, RECORDINGS_DIRECTORY: directory } = env;
  if (bucket && !url) throw new Error("Set the STORAGE_URL environment variable");
  if (bucket) return new ObjectStorage(url!, bucket);
  if (!directory) throw new Error("Set the RECORDINGS_DIRECTORY environment variable");
  return new LocalStorage(directory);
}

export class LocalStorage implements RecordingStorage, RecordingSource {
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

  async list(): Promise<StoredFile[]> {
    const names = await readdir(this.#directory);
    const files = await Promise.all(
      names.map(async (name) => {
        const path = join(this.#directory, name);
        const found = await stat(path).catch(() => undefined); // Deleted a moment ago.
        if (!found?.isFile()) return [];
        return [{ name, uri: pathToFileURL(path).href, version: String(found.mtimeMs) }];
      }),
    );
    return files.flat();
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
  storage: RecordingReader,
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
