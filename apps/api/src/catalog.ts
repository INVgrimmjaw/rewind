import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CapturedDelivery } from "@rewind/contracts";
import { LocalStorage, readRecording } from "@rewind/recordings";
import type { Recording, Store } from "@rewind/store";

const EXTENSION = ".ndjson.gz";
const KEEP_IN_MEMORY = 3;

/**
 * The recordings that can be opened: every valid file in one directory. New
 * files are added to the index when somebody asks for the list. A recording's
 * ID is its file name without the extension.
 */
export class Catalog {
  readonly #directory: string;
  readonly #store: Pick<Store, "addRecording" | "recordings">;
  readonly #storage = new LocalStorage(".");
  readonly #loaded = new Map<string, Promise<CapturedDelivery[]>>();
  /** Files that are not recordings, by name, with the time they were changed. */
  readonly #invalid = new Map<string, number>();
  #scan: Promise<Recording[]> | undefined;

  constructor(directory: string, store: Pick<Store, "addRecording" | "recordings">) {
    this.#directory = directory;
    this.#store = store;
  }

  /** Newest first. */
  list(): Promise<Recording[]> {
    // Requests that arrive together share one look at the directory.
    this.#scan ??= this.#index().finally(() => (this.#scan = undefined));
    return this.#scan;
  }

  async find(id: string): Promise<Recording | undefined> {
    return (await this.list()).find((recording) => recording.id === id);
  }

  /** The ID must come from `list`, so that it never names another file. */
  deliveries(id: string): Promise<CapturedDelivery[]> {
    const loaded =
      this.#loaded.get(id) ?? readRecording(this.#storage, this.uri(`${id}${EXTENSION}`));
    this.#loaded.delete(id);
    this.#loaded.set(id, loaded); // Now the most recent one.
    loaded.catch(() => this.#loaded.delete(id));
    for (const oldest of this.#loaded.keys()) {
      if (this.#loaded.size <= KEEP_IN_MEMORY) break;
      this.#loaded.delete(oldest);
    }
    return loaded;
  }

  uri(name: string): string {
    return pathToFileURL(join(this.#directory, name)).href;
  }

  async #index(): Promise<Recording[]> {
    const files = (await readdir(this.#directory)).filter((name) => name.endsWith(EXTENSION));
    const present = new Set(files.map((name) => name.slice(0, -EXTENSION.length)));
    const known = await this.#store.recordings();
    const missing = [...present].filter((id) => !known.some((recording) => recording.id === id));
    let added = false;
    for (const id of missing) added = (await this.#add(id)) || added;
    const all = added ? await this.#store.recordings() : known;
    return all.filter(({ id }) => present.has(id));
  }

  async #add(id: string): Promise<boolean> {
    const name = `${id}${EXTENSION}`;
    try {
      const { mtimeMs } = await stat(join(this.#directory, name));
      if (this.#invalid.get(name) === mtimeMs) return false;
      this.#invalid.set(name, mtimeMs);
    } catch {
      return false; // Deleted a moment ago.
    }
    try {
      const deliveries = await this.deliveries(id);
      const [first, last] = [deliveries[0]!, deliveries.at(-1)!];
      await this.#store.addRecording({
        id,
        service: first.service,
        uri: this.uri(name),
        messageCount: deliveries.length,
        firstSeq: first.seq,
        lastSeq: last.seq,
        startedAt: first.receivedAt,
        endedAt: last.receivedAt,
      });
      this.#invalid.delete(name);
      return true;
    } catch (error) {
      console.error(`Leaving out ${name}: ${error}`);
      return false;
    }
  }
}
