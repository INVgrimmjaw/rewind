import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { anyReader, ObjectStorage, readRecording, serveRecordings } from "@rewind/recordings";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBucket, startStorage, urls, type Running } from "./containers.js";

// Cloud Storage's API as somebody else understood it. The unit tests use the
// server in packages/recordings, which could share a mistake with its client.

const fixture = fileURLToPath(
  new URL("../../../fixtures/recordings/small.ndjson.gz", import.meta.url),
);
let running: Running;
let storage: ObjectStorage;
let server: Server | undefined;
beforeAll(async () => {
  running = await startStorage();
  await createBucket(running, "recordings");
  storage = new ObjectStorage(urls.storage(running), "recordings");
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await running?.container.stop();
});
const from = (content: Buffer) => Readable.from([content]);

describe("Cloud Storage's API", () => {
  it("stores, lists and returns a recording unchanged", async () => {
    const content = await readFile(fixture);
    const uri = await storage.write("rec_1.ndjson.gz", from(content));
    expect(uri).toBe("gs://recordings/rec_1.ndjson.gz");
    const [file] = await storage.list();
    expect(file).toEqual({ name: "rec_1.ndjson.gz", uri, version: expect.stringMatching(/^\d+$/) });
    expect(await buffer(storage.read(uri))).toEqual(content);
    expect(await readRecording(storage, uri)).toHaveLength(86);
  });

  it("works with unusual names, and with larger files", async () => {
    const content = randomBytes(5 * 1024 * 1024);
    const uri = await storage.write("a folder/ü & 100%.bin", from(content));
    expect(await buffer(storage.read(uri))).toEqual(content);
  });

  it("does not replace a file, or invent a missing one", async () => {
    await storage.write("once", from(Buffer.from("first")));
    await expect(storage.write("once", from(Buffer.from("second")))).rejects.toThrow("412");
    expect((await buffer(storage.read("gs://recordings/once"))).toString()).toBe("first");
    await expect(buffer(storage.read("gs://recordings/missing"))).rejects.toThrow("404");
  });

  it("is what the recordings server passes on to sandboxes", async () => {
    server = serveRecordings(storage, "recordings");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const files = await new ObjectStorage(url, "recordings").list();
    const { uri } = files.find(({ name }) => name === "rec_1.ndjson.gz")!;
    expect(await readRecording(anyReader(url), uri)).toHaveLength(86);
    // Sandboxes cannot write through it.
    const writing = new ObjectStorage(url, "recordings").write("new", from(Buffer.from("x")));
    await expect(writing).rejects.toThrow(/40[45]/);
  });
});
