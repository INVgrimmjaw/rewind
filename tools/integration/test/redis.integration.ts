import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { connectRedis, type SharedState } from "@rewind/queue";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startRedis, urls, type Running } from "./containers.js";

let redis: Running;
let state: SharedState;
let other: SharedState;
beforeAll(async () => {
  redis = await startRedis();
  [state, other] = [await connectRedis(urls.redis(redis)), await connectRedis(urls.redis(redis))];
});
afterAll(async () => {
  state?.close();
  other?.close();
  await redis?.container.stop();
});
const ask = async (...command: string[]) =>
  (await redis.container.exec(["redis-cli", ...command])).output.trim();

describe("Redis", () => {
  it("keeps verdicts for 7 days", async () => {
    expect(await state.cachedVerdict("unknown")).toBeUndefined();
    await state.cacheVerdict("hash", { verdict: "FAIL", seq: 36 });
    expect(await other.cachedVerdict("hash")).toEqual({ verdict: "FAIL", seq: 36 });
    const seconds = Number(await ask("TTL", "rewind:verdict:hash"));
    expect(seconds).toBeGreaterThan(7 * 24 * 3600 - 60);
    expect(seconds).toBeLessThanOrEqual(7 * 24 * 3600);
  });

  it("cancels only candidates above the one that failed, in that round", async () => {
    const session = randomUUID();
    await state.cancelAbove(session, 4, 2);
    const cancelled = (round: number) =>
      Promise.all([0, 1, 2, 3, 4].map((index) => other.isCancelled(session, round, index)));
    expect(await cancelled(4)).toEqual([false, false, false, true, true]);
    expect(await cancelled(5)).toEqual([false, false, false, false, false]);
  });

  it("lets one coordinator at a time run a session", async () => {
    const session = randomUUID();
    const first = await state.lock(session);
    let second: Awaited<ReturnType<SharedState["lock"]>> | undefined;
    const waiting = other.lock(session).then((lock) => (second = lock));
    await sleep(1_500);
    expect(second).toBeUndefined();
    await first.release();
    await waiting;
    await second!.held();
    await second!.release();
  });

  it("tells a coordinator that another one took over", async () => {
    const session = randomUUID();
    const lock = await state.lock(session);
    await ask("SET", `rewind:lock:session:${session}`, "someone else");
    // It asks again only when its lock would have expired, or every 10 seconds.
    await vi.waitFor(() => expect(lock.held()).rejects.toThrow("took over"), {
      timeout: 15_000,
      interval: 500,
    });
  });

  it("sends progress to everyone who watches that session", async () => {
    const [mine, theirs] = [randomUUID(), randomUUID()];
    const [a, b]: [unknown[], unknown[]] = [[], []];
    const stop = await state.watchProgress(mine, (progress) => a.push(progress));
    await state.watchProgress(mine, (progress) => b.push(progress));
    await other.publishProgress(theirs, { round: 9 });
    await other.publishProgress(mine, { round: 1 });
    await vi.waitFor(() => expect([a, b]).toEqual([[{ round: 1 }], [{ round: 1 }]]));
    stop();
    await other.publishProgress(mine, { round: 2 });
    await vi.waitFor(() => expect(b).toHaveLength(2));
    expect(a).toHaveLength(1);
  });

  it("counts as empty while it is away, and is used again afterwards", async () => {
    await state.cacheVerdict("before", { verdict: "PASS" });
    await redis.container.exec(["redis-cli", "CLIENT", "PAUSE", "4000", "ALL"]);
    expect(await state.cachedVerdict("before")).toBeUndefined();
    expect(await state.isCancelled("any", 1, 1)).toBe(false);
    await vi.waitFor(async () => expect(await state.cachedVerdict("before")).toBeDefined(), 10_000);
  });
});
