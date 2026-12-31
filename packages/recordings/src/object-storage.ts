import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { GOOGLE_STORAGE, googleSignIn } from "./google.js";
import type { RecordingSource, RecordingStorage, StoredFile } from "./index.js";

const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000];
const TIMEOUT_MS = 60_000;
const signInToGoogle = googleSignIn();

/**
 * Recordings in a bucket, through Cloud Storage's JSON API. It signs in only to
 * Google's own address. Rewind's recordings server speaks the same API.
 */
export class ObjectStorage implements RecordingSource, RecordingStorage {
  readonly #url: string;
  readonly #bucket: string;
  readonly #signIn: (() => Promise<string>) | undefined;

  constructor(url: string, bucket: string, signIn?: () => Promise<string>) {
    this.#url = url.replace(/\/$/, "");
    this.#bucket = bucket;
    this.#signIn = signIn ?? (this.#url === GOOGLE_STORAGE ? signInToGoogle : undefined);
  }

  /** The bucket is part of the URI: gs://bucket/name. */
  read(uri: string): Readable {
    const [, bucket, name] = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri) ?? [];
    if (!bucket || !name) throw new Error(`Not an object's address: ${uri}`);
    const path = `/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}?alt=media`;
    const request = this.#request.bind(this);
    return Readable.from(
      (async function* () {
        const { body } = await request(path);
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
      const response = await this.#request(
        `/storage/v1/b/${encodeURIComponent(this.#bucket)}/o${query}`,
      );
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

  /** Never replaces a file. A reader sees all of the new one, or nothing. */
  async write(name: string, content: Readable): Promise<string> {
    // Kept in memory, so that it can be sent again. A recording is a few MB at most.
    const body = await buffer(content);
    const query = new URLSearchParams({ uploadType: "media", name, ifGenerationMatch: "0" });
    await this.#request(`/upload/storage/v1/b/${encodeURIComponent(this.#bucket)}/o?${query}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body,
    });
    return `gs://${this.#bucket}/${name}`;
  }

  /** Repeats a request that got no answer, so that a restart of the server fails no replay. */
  async #request(path: string, init: RequestInit = {}): Promise<Response> {
    const url = this.#url + path;
    for (let attempt = 0; ; attempt++) {
      const delay = RETRY_DELAYS_MS[attempt];
      try {
        const headers = new Headers(init.headers);
        if (this.#signIn) headers.set("authorization", `Bearer ${await this.#signIn()}`);
        const signal = AbortSignal.timeout(TIMEOUT_MS);
        const response = await fetch(url, { ...init, headers, signal });
        if (response.ok) return response;
        await response.body?.cancel();
        // The file exists already, because an earlier try did arrive.
        if (response.status === 412 && attempt > 0) return response;
        const temporary = response.status >= 500 || response.status === 429;
        if (!temporary || delay === undefined)
          throw new HttpError(`${url} answered ${response.status}`);
      } catch (error) {
        if (error instanceof HttpError || delay === undefined) throw error;
      }
      await sleep(delay);
    }
  }
}

class HttpError extends Error {}
