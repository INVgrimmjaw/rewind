import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { parseCapturedDelivery } from "@rewind/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { defaultTimeoutMs, drive } from "../src/drive.js";
import { createLauncher, startRemote } from "../src/launcher.js";
import { replayDeliveries, selectSeqs } from "../src/replay.js";

const entry = fileURLToPath(new URL("fixtures/service.mjs", import.meta.url));
const delivery = (seq: number, sku = "A") =>
  parseCapturedDelivery({
    schemaVersion: 1,
    deliveryId: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    service: "inventory",
    seq,
    receivedAt: "2026-12-25T14:03:11.482Z",
    source: { topic: "shop.inventory", partition: 0, offset: seq },
    type: "inventory.restocked",
    messageId: `restock-${seq}`,
    causationId: null,
    entities: [`sku:${sku}`],
    payload: { sku, qty: 1 },
  });

async function launch(entryOf?: (service: string) => string) {
  const server = createLauncher(entryOf);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const close = (server: Server) => {
  server.close();
  server.closeAllConnections();
};

describe.each(["directly", "through a launcher"])("drive, with the service started %s", (how) => {
  // A launcher runs one service at a time, so each replay gets its own.
  const launchers: Server[] = [];
  afterAll(() => launchers.forEach(close));

  const run = async (
    deliveries: ReturnType<typeof delivery>[],
    { violationAfter = Infinity, timeoutMs = 10_000, databaseUrl = "unused" } = {},
  ) => {
    let checks = 0;
    const { server, url } = await launch(() => entry);
    launchers.push(server);
    return drive({
      entry: how === "directly" ? entry : "must not be used",
      ...(how !== "directly" && {
        start: (database: string) => startRemote(url, "inventory", database),
      }),
      databaseUrl,
      deliveries,
      findViolation: async () => (++checks >= violationAfter ? "broken" : undefined),
      timeoutMs,
    });
  };

  it("gives PASS when every message is handled and the invariant holds", async () => {
    expect(await run([delivery(1), delivery(2)])).toMatchObject({ verdict: "PASS", handled: 2 });
  });

  it("gives FAIL at the first message that breaks the invariant", async () => {
    expect(
      await run([delivery(1), delivery(5), delivery(6)], { violationAfter: 2 }),
    ).toMatchObject({ verdict: "FAIL", seq: 5, reason: "broken", handled: 2 });
  });

  it.each([
    ["throws", "throw", "boom"],
    ["crashes", "exit", "stopped responding"],
    ["hangs", "hang", "took longer than 1000 ms"],
  ])("gives UNRESOLVED when the service %s", async (_, sku, reason) => {
    const result = await run([delivery(1), delivery(2, sku), delivery(3)], { timeoutMs: 1000 });
    expect(result).toMatchObject({ verdict: "UNRESOLVED", seq: 2, handled: 1 });
    expect(result.reason).toContain(reason);
  });

  it("throws, without a verdict, when the service cannot start", async () => {
    await expect(run([delivery(1)], { databaseUrl: "broken" })).rejects.toThrow("cannot start");
  });

  it("digests what was published, so that replays can be compared", async () => {
    const [a, b, c] = await Promise.all([
      run([delivery(1), delivery(2)]),
      run([delivery(1), delivery(2)]),
      run([delivery(1), delivery(3)]),
    ]);
    expect(a.publishedDigest).toBe(b.publishedDigest);
    expect(a.publishedDigest).not.toBe(c.publishedDigest);
  });
});

describe("the launcher", () => {
  const start = async () => {
    const launcher = await launch(() => entry);
    return { ...launcher, service: await startRemote(launcher.url, "inventory", "unused") };
  };
  const answers = async (port: number) =>
    fetch(`http://127.0.0.1:${port}`, { method: "POST", body: JSON.stringify(delivery(1)) }).then(
      ({ ok }) => ok,
      () => false,
    );

  it("stops the service", async () => {
    const { server, service } = await start();
    expect(await answers(service.port)).toBe(true);
    await service.stop();
    expect(await answers(service.port)).toBe(false);
    close(server);
  });

  it("stops a service that its replayer left behind, before starting another", async () => {
    const { server, url, service } = await start();
    const next = await startRemote(url, "inventory", "unused");
    expect(await answers(service.port)).toBe(false);
    expect(await answers(next.port)).toBe(true);
    await next.stop();
    close(server);
  });

  it("gives no verdict when it was restarted and lost the service", async () => {
    const { server, url } = await launch(() => entry);
    const replay = drive({
      entry,
      databaseUrl: "unused",
      deliveries: [delivery(1, "exit")],
      findViolation: async () => undefined,
      timeoutMs: 10_000,
      start: async (database) => {
        const service = await startRemote(url, "inventory", database);
        await startRemote(url, "inventory", database).then((other) => other.stop());
        return service;
      },
    });
    await expect(replay).rejects.toThrow("No service was started");
    close(server);
  });

  it("starts only services, by name", async () => {
    const { server, url } = await launch();
    for (const name of ["../../tools/demo", "", "a/b"])
      await expect(startRemote(url, name, "unused")).rejects.toThrow("Not the name of a service");
    close(server);
  });
});

it("scales the default timeout with the number of messages", () => {
  expect(defaultTimeoutMs(0)).toBe(30_000);
  expect(defaultTimeoutMs(5_000)).toBe(530_000);
});

describe("selectSeqs", () => {
  const recorded = [delivery(1), delivery(4), delivery(9)];

  it("keeps recorded order, whatever order is asked for", () => {
    expect(selectSeqs(recorded, [9, 1, 9]).map((d) => d.seq)).toEqual([1, 9]);
  });

  it("rejects a seq that was not recorded", () => {
    expect(() => selectSeqs(recorded, [1, 2])).toThrow("seq 2");
  });
});

it("rejects an unknown invariant and an empty selection before touching the database", async () => {
  const options = { databaseUrl: "postgres://nowhere.invalid/replay", timeoutMs: 1 };
  await expect(
    replayDeliveries({ ...options, deliveries: [delivery(1)], invariant: "toString" }),
  ).rejects.toThrow("Unknown invariant");
  await expect(
    replayDeliveries({ ...options, deliveries: [], invariant: "stock-not-negative" }),
  ).rejects.toThrow("no messages");
});
