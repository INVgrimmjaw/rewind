import type { CapturedDelivery } from "@rewind/contracts";
import { readRecording, type RecordingSource, type StoredFile } from "@rewind/recordings";
import type { Recording, Store } from "@rewind/store";

const EXTENSION = ".ndjson.gz";
const KEEP_IN_MEMORY = 3;

/**
 * The recordings that can be opened: every valid file in one place. New
 * files are added to the index when somebody asks for the list. A recording's
 * ID is its file name without the extension.
 */
export class Catalog {
  readonly #storage: RecordingSource;
  readonly #store: Pick<Store, "addRecording" | "recordings">;
  readonly #loaded = new Map<string, Promise<CapturedDelivery[]>>();
  /** Files that are not recordings, by name, with their version. */
  readonly #invalid = new Map<string, string>();
  /** Where the listed recordings are, by ID. */
  #uris = new Map<string, string>();
  #scan: Promise<Recording[]> | undefined;

  constructor(storage: RecordingSource, store: Pick<Store, "addRecording" | "recordings">) {
    this.#storage = storage;
    this.#store = store;
  }

  /** Newest first. */
  list(): Promise<Recording[]> {
    // Requests that arrive together share one look at the files.
    this.#scan ??= this.#index().finally(() => (this.#scan = undefined));
    return this.#scan;
  }

  async find(id: string): Promise<Recording | undefined> {
    return (await this.list()).find((recording) => recording.id === id);
  }

  /** The ID must come from `list`, so that it never names another file. */
  deliveries(id: string): Promise<CapturedDelivery[]> {
    const loaded = this.#loaded.get(id) ?? this.#read(id);
    this.#loaded.delete(id);
    this.#loaded.set(id, loaded); // Now the most recent one.
    loaded.catch(() => this.#loaded.delete(id));
    for (const oldest of this.#loaded.keys()) {
      if (this.#loaded.size <= KEEP_IN_MEMORY) break;
      this.#loaded.delete(oldest);
    }
    return loaded;
  }

  /** Where this API finds the recording. The index may name the recorder's path. */
  uri(id: string): string {
    const uri = this.#uris.get(id);
    if (!uri) throw new Error(`The recording ${id} has not been listed`);
    return uri;
  }

  async #read(id: string): Promise<CapturedDelivery[]> {
    return readRecording(this.#storage, this.uri(id));
  }

  async #index(): Promise<Recording[]> {
    const present = new Map(
      (await this.#storage.list())
        .filter(({ name }) => name.endsWith(EXTENSION))
        .map((file) => [file.name.slice(0, -EXTENSION.length), file]),
    );
    this.#uris = new Map([...present].map(([id, { uri }]) => [id, uri]));
    const known = await this.#store.recordings();
    let added = false;
    for (const [id, file] of present)
      if (!known.some((recording) => recording.id === id))
        added = (await this.#add(id, file)) || added;
    const all = added ? await this.#store.recordings() : known;
    return all.filter(({ id }) => present.has(id));
  }

  async #add(id: string, { name, uri, version }: StoredFile): Promise<boolean> {
    if (this.#invalid.get(name) === version) return false;
    this.#invalid.set(name, version);
    try {
      const deliveries = await this.deliveries(id);
      const [first, last] = [deliveries[0]!, deliveries.at(-1)!];
      await this.#store.addRecording({
        id,
        service: first.service,
        uri,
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
