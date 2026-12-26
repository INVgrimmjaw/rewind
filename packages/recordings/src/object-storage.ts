import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import type { RecordingSource, StoredFile } from "./index.js";

const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000];
const TIMEOUT_MS = 60_000;

/**
 * Recordings in a bucket, read through Cloud Storage's JSON API. It has only
 * been used with the server in this package, and does not sign in yet: real
 * Cloud Storage is part of milestone 7.
 */
export class ObjectStorage implements RecordingSource {
  readonly #url: string;
  readonly #bucket: string;

  constructor(url: string, bucket: string) {
    this.#url = url.replace(/\/$/, "");
    this.#bucket = bucket;
  }

  /** The bucket is part of the URI: gs://bucket/name. */
  read(uri: string): Readable {
    const [, bucket, name] = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri) ?? [];
    if (!bucket || !name) throw new Error(`Not an object's address: ${uri}`);
    const path = `${bucket}/o/${encodeURIComponent(name)}?alt=media`;
    const get = this.#get.bind(this);
    return Readable.from(
      (async function* () {
        const { body } = await get(path);
        if (body) yield* Readable.fromWeb(body as ReadableStream);
      })(),
      { objectMode: false },
    );
  }

  async list(): Promise<StoredFile[]> {
    const files: StoredFile[] = [];
    let page: string | undefined;
    do {
      const query = page ? `?pageToken=${encodeURIComponent(page)}` : "";
      const response = await this.#get(`${encodeURIComponent(this.#bucket)}/o${query}`);
      const { items = [], nextPageToken } = (await response.json()) as {
        items?: { name: string; generation: string }[];
        nextPageToken?: string;
      };
      for (const { name, generation } of items)
        files.push({ name, uri: `gs://${this.#bucket}/${name}`, version: generation });
      page = nextPageToken;
    } while (page);
    return files;
  }

  /** Repeats a request that got no answer, so that a restart of the server fails no replay. */
  async #get(path: string): Promise<Response> {
    const url = `${this.#url}/storage/v1/b/${path}`;
    for (let attempt = 0; ; attempt++) {
      const delay = RETRY_DELAYS_MS[attempt];
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (response.ok) return response;
        await response.body?.cancel();
        if (response.status < 500 || delay === undefined)
          throw new HttpError(`${url} answered ${response.status}`);
      } catch (error) {
        if (error instanceof HttpError || delay === undefined) throw error;
      }
      await sleep(delay);
    }
  }
}

class HttpError extends Error {}
