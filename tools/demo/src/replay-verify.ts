import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { CapturedDelivery } from "@rewind/contracts";
import { record } from "@rewind/recorder";
import { LocalStorage, readRecording } from "@rewind/recordings";
import { replayDeliveries, selectSeqs, type ReplayResult } from "@rewind/replayer";
import type { Order } from "@rewind/traffic-generator";
import { runDemo } from "./run.js";
import { freePorts, Stack } from "./stack.js";

// The milestone 3 check: record a run of the shop, then replay the recording.
const REPLAYS = 20;
const plan = { seed: 42, orders: 100 };
const directory = join(".rewind", "verify");

const failures: string[] = [];
const started = performance.now();
await rm(directory, { recursive: true, force: true });

await Promise.all([
  withRecording("duplicate on", true, async (recorded, target, replay) => {
    const digests = new Set<string>();
    for (let i = 1; i <= REPLAYS; i++) {
      const result = await replay(recorded);
      digests.add(`${result.verdict} ${result.seq} ${result.publishedDigest}`);
      expectVerdict(`full recording, replay ${String(i).padStart(2)}`, result, ["FAIL"]);
    }
    report(`all ${REPLAYS} replays were identical`, digests.size === 1, `${digests.size} variants`);

    const four = recorded.filter(
      ({ type, payload }) =>
        (type === "inventory.restocked" && payload.sku === target.sku) ||
        (type !== "inventory.restocked" &&
          "orderId" in payload &&
          payload.orderId === target.orderId),
    );
    const names = four.map(({ seq, type }) => `${type} (seq ${seq})`);
    report(
      "expected messages found",
      four.map((d) => d.type).join() ===
        "inventory.restocked,order.placed,payment.completed,payment.completed" &&
        four[2]!.messageId === four[3]!.messageId &&
        four[2]!.deliveryId !== four[3]!.deliveryId,
      names.join(", "),
    );
    expectVerdict("the 4 messages alone", await replay(four), ["FAIL"]);
    for (const [i, name] of names.entries())
      expectVerdict(`without ${name}`, await replay(four.toSpliced(i, 1)), ["PASS", "UNRESOLVED"]);
  }),
  withRecording("duplicate off", false, async (recorded, _, replay) => {
    expectVerdict("full recording without the duplicate", await replay(recorded), ["PASS"]);
  }),
]);

console.log(`\n${failures.length === 0 ? "PASS" : `FAIL: ${failures.join("; ")}`}`);
console.log(`Took ${Math.round((performance.now() - started) / 1000)} s`);
process.exitCode = failures.length === 0 ? 0 : 1;

/** Runs the shop from empty, records inventory and hands over the recording. */
async function withRecording(
  name: string,
  duplicate: boolean,
  check: (
    recorded: CapturedDelivery[],
    target: Order,
    replay: (deliveries: CapturedDelivery[]) => Promise<ReplayResult>,
  ) => Promise<void>,
): Promise<void> {
  const options = {
    project: `rewind-replay-${duplicate ? "on" : "off"}`,
    ...(await freePorts()),
  };
  const stack = new Stack(options);
  try {
    const run = await runDemo({ ...plan, duplicate }, options, { keepContainers: true });
    report(`live run, ${name}`, run.problems.length === 0, run.problems.join("; ") || "as expected");
    const storage = new LocalStorage(directory);
    const recording = await record({
      service: "inventory",
      brokers: stack.brokers,
      databaseUrl: stack.databaseUrl("rewind"),
      storage,
    });
    console.log(`Recorded ${recording.messageCount} messages, ${name}`);
    const recorded = await readRecording(storage, recording.uri);
    await check(recorded, run.target, (deliveries) =>
      replayDeliveries({
        deliveries: selectSeqs(recorded, deliveries.map((d) => d.seq)),
        invariant: "stock-not-negative",
        databaseUrl: stack.databaseUrl("replay", "replay"),
        timeoutMs: 60_000,
      }),
    );
  } catch (error) {
    console.error(error);
    report(name, false, "stopped by an error");
  } finally {
    await stack.remove();
  }
}

function expectVerdict(
  name: string,
  { verdict, reason, handled }: ReplayResult,
  allowed: ReplayResult["verdict"][],
): void {
  report(name, allowed.includes(verdict), `${verdict} after ${handled} messages. ${reason ?? ""}`);
}

function report(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "ok  " : "BAD "} ${name}: ${detail}`);
  if (!ok) failures.push(name);
}
