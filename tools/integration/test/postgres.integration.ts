import { randomUUID } from "node:crypto";
import type { JobOutcome } from "@rewind/contracts";
import { ReplayDatabase } from "@rewind/replayer";
import { Store, type SavedReplay } from "@rewind/store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startPostgres, urls, type Running } from "./containers.js";

let postgres: Running;
let store: Store;
beforeAll(async () => {
  postgres = await startPostgres();
  store = await Store.connect(urls.postgres(postgres));
  await store.createTables();
});
afterAll(async () => {
  await store?.close();
  await postgres?.container.stop();
});

const session = () => ({
  sessionId: `ses_${randomUUID()}`,
  recordingUri: "file:///recordings/small.ndjson.gz",
  invariant: "stock-not-negative",
  slice: true,
  cache: true,
});
const outcome = (verdict: JobOutcome["verdict"]): JobOutcome => ({
  verdict,
  handled: 3,
  timedOut: false,
  durationMs: 12,
});

describe("PostgreSQL", () => {
  it("creates its tables although several processes start at once", async () => {
    const stores = await Promise.all(
      Array.from({ length: 5 }, () => Store.connect(urls.postgres(postgres))),
    );
    await Promise.all(stores.map((each) => each.createTables()));
    await Promise.all(stores.map((each) => each.close()));
  });

  it("starts a session once, however often the command arrives", async () => {
    const command = session();
    await store.addSession(command);
    await store.setStatus(command.sessionId, "SHRINKING");
    await store.addSession(command);
    expect(await store.session(command.sessionId)).toMatchObject({ ...command, status: "SHRINKING" });
    await store.endSession(command.sessionId, "CANCELLED", {});
  });

  it("runs sessions in the order in which they came, and skips those that ended", async () => {
    const [first, second] = [session(), session()];
    await store.addSession(first);
    await store.addSession(second);
    expect((await store.nextSession())?.sessionId).toBe(first.sessionId);
    await store.endSession(first.sessionId, "ERROR", { reason: "test" });
    expect((await store.nextSession())?.sessionId).toBe(second.sessionId);
    await store.endSession(second.sessionId, "DONE", {});
    expect(await store.nextSession()).toBeUndefined();
  });

  it("counts sessions that wait or run, and those of the last hour", async () => {
    const before = await store.sessionCounts();
    const [waiting, ended] = [session(), session()];
    await store.addSession(waiting);
    await store.addSession(ended);
    await store.endSession(ended.sessionId, "DONE", {});
    expect(await store.sessionCounts()).toEqual({
      unfinished: before.unfinished + 1,
      lastHour: before.lastHour + 2,
    });
    await store.endSession(waiting.sessionId, "CANCELLED", {});
  });

  it("keeps the first verdict of a job, because a job can run twice", async () => {
    const { sessionId, ...rest } = session();
    await store.addSession({ sessionId, ...rest });
    const replay: SavedReplay = {
      ...{ jobId: `${sessionId}.1.0`, phase: "shrink", round: 1, index: 0 },
      ...{ hash: "h", messageCount: 3, published: false },
    };
    await store.addReplay(sessionId, replay);
    await store.markPublished(replay.jobId);
    expect(await store.saveVerdict(replay.jobId, outcome("FAIL"), "replay")).toBeDefined();
    expect(await store.saveVerdict(replay.jobId, outcome("PASS"), "replay")).toBeUndefined();
    const [saved] = await store.replays(sessionId);
    expect(saved).toMatchObject({ published: true, verdict: { outcome: { verdict: "FAIL" } } });
    await store.endSession(sessionId, "DONE", {});
  });

  it("refuses to empty a database that is not meant for replays", async () => {
    await expect(ReplayDatabase.claim([urls.postgres(postgres)])).rejects.toThrow(
      "Refusing to reset rewind",
    );
  });
});
