import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  anyReader,
  LocalStorage,
  ObjectStorage,
  readRecording,
  serveRecordings,
} from "../src/index.js";

const fixture = fileURLToPath(
  new URL("../../../fixtures/recordings/small.ndjson.gz", import.meta.url),
);

let directory: string;
let server: Server;
let url: string;
const servers: Server[] = [];

async function listen(created: Server): Promise<string> {
  servers.push(created);
  created.listen(0, "127.0.0.1");
  await once(created, "listening");
  return `http://127.0.0.1:${(created.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rewind-"));
  await mkdir(join(directory, "bucket"));
  await copyFile(fixture, join(directory, "bucket", "small.ndjson.gz"));
  await writeFile(join(directory, "secret.txt"), "not a recording");
  server = serveRecordings(new LocalStorage(join(directory, "bucket")), "recordings");
  url = await listen(server);
});
afterEach(async () => {
  for (const each of servers.splice(0)) {
    each.close();
    each.closeAllConnections();
  }
  await rm(directory, { recursive: true });
});

describe("object storage", () => {
  it("lists and reads the same recordings as the disk behind it", async () => {
    const storage = new ObjectStorage(`${url}/`, "recordings");
    const files = await storage.list();
    expect(files.map(({ name, uri }) => ({ name, uri }))).toEqual([
      { name: "small.ndjson.gz", uri: "gs://recordings/small.ndjson.gz" },
    ]);
    expect(await buffer(storage.read(files[0]!.uri))).toEqual(await readFile(fixture));
    expect(await readRecording(storage, files[0]!.uri)).toHaveLength(86);
  });

  it("gives a replaced file another version", async () => {
    const storage = new ObjectStorage(url, "recordings");
    const [before] = await storage.list();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(directory, "bucket", "small.ndjson.gz"), "changed");
    const [after] = await storage.list();
    expect(after!.version).not.toBe(before!.version);
  });

  it("follows every page of a long list", async () => {
    const pages: Record<string, object> = {
      first: { items: [{ name: "a", generation: "1" }], nextPageToken: "t 2" },
      "t 2": { items: [{ name: "b", generation: "2" }], nextPageToken: "t3" },
      t3: {},
    };
    const paged = await listen(
      createServer((request, response) => {
        const token = new URL(request.url!, "http://x").searchParams.get("pageToken");
        response.end(JSON.stringify(pages[token ?? "first"]));
      }),
    );
    const files = await new ObjectStorage(paged, "b").list();
    expect(files.map(({ name }) => name)).toEqual(["a", "b"]);
  });

  it("waits for a server that is restarting", async () => {
    let requests = 0;
    const restarting = await listen(
      createServer((request, response) => {
        requests++;
        if (requests === 1) return void request.socket.destroy();
        if (requests === 2) return void response.writeHead(503).end();
        response.end("content");
      }),
    );
    const content = new ObjectStorage(restarting, "b").read("gs://b/name");
    expect((await buffer(content)).toString()).toBe("content");
    expect(requests).toBe(3);
  });

  it("does not repeat a request for a missing file", async () => {
    const reading = buffer(new ObjectStorage(url, "recordings").read("gs://recordings/missing"));
    await expect(reading).rejects.toThrow("answered 404");
  });

  it("fails when the connection breaks in the middle of a file", async () => {
    const breaking = await listen(
      createServer((_, response) => {
        response.writeHead(200, { "content-length": "100" });
        response.write("half", () => response.destroy());
      }),
    );
    await expect(buffer(new ObjectStorage(breaking, "b").read("gs://b/name"))).rejects.toThrow();
  });
});

describe("the recordings server", () => {
  const status = async (path: string, method = "GET") =>
    (await fetch(url + path, { method })).status;

  it("answers health checks", async () => {
    expect(await status("/healthz")).toBe(200);
  });

  it("opens nothing outside its directory", async () => {
    const objects = "/storage/v1/b/recordings/o";
    expect(await status(`${objects}/..%2Fsecret.txt?alt=media`)).toBe(404);
    expect(await status(`${objects}/${encodeURIComponent(join(directory, "secret.txt"))}?alt=media`)).toBe(404);
    expect(await status("/storage/v1/b/other/o")).toBe(404);
  });

  it("refuses a badly encoded name", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    expect(await status("/storage/v1/b/recordings/o/%zz?alt=media")).toBe(400);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("refuses %s", async (method) => {
    expect(await status("/storage/v1/b/recordings/o/small.ndjson.gz", method)).toBe(405);
    expect(await readFile(join(directory, "bucket", "small.ndjson.gz"))).toEqual(
      await readFile(fixture),
    );
  });
});

describe("anyReader", () => {
  it("chooses the storage by the kind of address", async () => {
    const reader = anyReader(url);
    expect(await readRecording(reader, pathToFileURL(fixture).href)).toEqual(
      await readRecording(reader, "gs://recordings/small.ndjson.gz"),
    );
  });

  it("explains what is missing", () => {
    expect(() => anyReader(undefined).read("gs://recordings/a")).toThrow("STORAGE_URL");
  });
});
