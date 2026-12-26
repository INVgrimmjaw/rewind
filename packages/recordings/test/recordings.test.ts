import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { parseCapturedDelivery, type CapturedDelivery } from "@rewind/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalStorage, readRecording, writeRecording } from "../src/index.js";

const delivery = (seq: number, service = "inventory"): CapturedDelivery =>
  parseCapturedDelivery({
    schemaVersion: 1,
    deliveryId: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    service,
    seq,
    receivedAt: "2026-12-25T14:03:11.482Z",
    source: { topic: "shop.inventory", partition: 0, offset: seq },
    type: "inventory.restocked",
    messageId: "same-message",
    causationId: null,
    entities: ["sku:é"],
    payload: { sku: "é", qty: 1 },
  });

let directory: string;
let storage: LocalStorage;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rewind-"));
  storage = new LocalStorage(join(directory, "recordings"));
});
afterEach(() => rm(directory, { recursive: true }));

describe("recordings", () => {
  it("reads back what was written, in order", async () => {
    const deliveries = [delivery(3), delivery(4), delivery(9)];
    const uri = await writeRecording(storage, "a.ndjson.gz", deliveries);
    expect(await readRecording(storage, uri)).toEqual(deliveries);
  });

  it("stores gzipped JSON, one delivery per line", async () => {
    await writeRecording(storage, "a.ndjson.gz", [delivery(1), delivery(2)]);
    const text = gunzipSync(
      await readFile(join(directory, "recordings", "a.ndjson.gz")),
    ).toString();
    expect(text.trimEnd().split("\n").map((line) => JSON.parse(line).seq)).toEqual([1, 2]);
  });

  it("leaves no file behind when writing fails", async () => {
    async function* broken() {
      yield delivery(1);
      throw new Error("Kafka is down");
    }
    await expect(writeRecording(storage, "a.ndjson.gz", broken())).rejects.toThrow("Kafka is down");
    expect(await readdir(join(directory, "recordings"))).toEqual([]);
  });

  it("rejects a missing file", async () => {
    const uri = pathToFileURL(join(directory, "missing.ndjson.gz")).href;
    await expect(readRecording(storage, uri)).rejects.toThrow("ENOENT");
  });

  it.each([
    ["an empty recording", []],
    ["repeated seqs", [delivery(1), delivery(1)]],
    ["falling seqs", [delivery(2), delivery(1)]],
    ["two services", [delivery(1), delivery(2, "orders")]],
    ["an invalid delivery", [{ ...delivery(1), type: "unknown" }]],
  ])("rejects %s", async (_, deliveries) => {
    const path = join(directory, "bad.ndjson.gz");
    await writeFile(path, gzipSync(deliveries.map((d) => `${JSON.stringify(d)}\n`).join("")));
    await expect(readRecording(storage, pathToFileURL(path).href)).rejects.toThrow();
  });
});
