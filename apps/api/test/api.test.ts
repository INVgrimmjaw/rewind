import { once } from "node:events";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import type { Command } from "@rewind/contracts";
import { LocalStorage, readRecording } from "@rewind/recordings";
import { isFinal, type Recording, type SavedReplay, type Session } from "@rewind/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type Limits } from "../src/app.js";
import { Catalog } from "../src/catalog.js";
import type { RecordingDetails, SessionEvent } from "../src/types.js";

const fixture = fileURLToPath(
  new URL("../../../fixtures/recordings/small.ndjson.gz", import.meta.url),
);
const violation = { key: "sku:SKU-0002", description: "onHand of SKU-0002 is -1" };

/** The API over HTTP, with PostgreSQL, RabbitMQ and Redis in memory. */
let api: Awaited<ReturnType<typeof start>>;
beforeEach(async () => (api = await start()));
afterEach(() => api.stop());

async function start(limits?: Limits) {
  const directory = await mkdtemp(join(tmpdir(), "rewind-api-"));
  await copyFile(fixture, join(directory, "small.ndjson.gz"));
  const recordings: Recording[] = [];
  const sessions = new Map<string, Session>();
  const replays: SavedReplay[] = [];
  const commands: Command[] = [];
  const watchers = new Set<() => void>();

  const store = {
    recordings: async () => [...recordings],
    addRecording: async (recording: Recording) => void recordings.push(recording),
    session: async (id: string) => sessions.get(id),
    sessions: async () => [...sessions.values()].reverse(),
    sessionCounts: async () => ({
      unfinished: [...sessions.values()].filter(({ status }) => !isFinal(status)).length,
      lastHour: sessions.size,
    }),
    addSession: async (session: Pick<Session, "sessionId" | "recordingUri">) =>
      void addSession(session),
    requestCancel: async (id: string) => void (sessions.get(id)!.cancelRequested = true),
    replays: async () => replays,
    attempts: async () => [],
  };
  const addSession = (session: Partial<Session>): Session => {
    const complete: Session = {
      sessionId: `ses_${sessions.size + 1}0000000`,
      recordingUri: "file:///recordings/small.ndjson.gz",
      invariant: "stock-not-negative",
      slice: true,
      cache: true,
      status: "QUEUED",
      cancelRequested: false,
      build: null,
      violation: null,
      remaining: null,
      result: null,
      reason: null,
      startedAt: null,
      endedAt: null,
      ...session,
    };
    sessions.set(complete.sessionId, complete);
    return complete;
  };
  const app = createApp({
    store,
    catalog: new Catalog(new LocalStorage(directory), store),
    state: {
      watchProgress: async (_, onProgress) => {
        const watcher = () => onProgress({});
        watchers.add(watcher);
        return () => watchers.delete(watcher);
      },
    },
    send: async (command) => void commands.push(command),
    invariants: [{ name: "stock-not-negative", description: "Stock never goes below zero" }],
    allowedHosts: ["localhost", "127.0.0.1"],
    refreshMs: 60_000,
    ...(limits && { limits }),
  });
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return {
    base,
    directory,
    recordings,
    replays,
    commands,
    watchers,
    addSession,
    changed: () => watchers.forEach((watcher) => watcher()),
    get: async (path: string) => {
      const response = await fetch(base + path);
      return { status: response.status, body: (await response.json()) as any };
    },
    post: async (path: string, body: unknown = {}, type = "application/json") => {
      const response = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": type },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as any };
    },
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true });
    },
  };
}

describe("limits, for when strangers can open the app", () => {
  const body = { recordingId: "small", invariant: "stock-not-negative" };
  const limited = async (limits: Partial<Limits>) => {
    await api.stop();
    api = await start({ unfinished: Infinity, perHour: Infinity, watchers: Infinity, ...limits });
  };

  it("lets no more searches wait than allowed, even if they start together", async () => {
    await limited({ unfinished: 2 });
    const answers = await Promise.all(Array.from({ length: 5 }, () => api.post("/sessions", body)));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 201, 429, 429, 429]);
    expect(api.commands).toHaveLength(2);
    expect(answers.find(({ status }) => status === 429)!.body.error).toContain("Too many searches");
  });

  it("counts searches that have ended only towards the hour", async () => {
    await limited({ unfinished: 1, perHour: 2 });
    api.addSession({ status: "DONE" });
    expect((await api.post("/sessions", body)).status).toBe(201);
    await limited({ perHour: 1 });
    api.addSession({ status: "DONE" });
    const { status, body: answer } = await api.post("/sessions", body);
    expect([status, answer.error]).toEqual([429, expect.stringContaining("last hour")]);
  });

  it("limits who can watch at once, and frees the place afterwards", async () => {
    await limited({ watchers: 1 });
    const { sessionId } = api.addSession({ status: "SHRINKING" });
    const watch = (signal?: AbortSignal) =>
      fetch(`${api.base}/sessions/${sessionId}/events`, { signal: signal ?? null });
    const leave = new AbortController();
    expect((await watch(leave.signal)).status).toBe(200);
    expect((await watch()).status).toBe(503);
    leave.abort();
    await vi.waitFor(async () => {
      const again = new AbortController();
      const { status } = await watch(again.signal);
      again.abort();
      expect(status).toBe(200);
    });
  });

  it("does not limit anything by default", async () => {
    for (let i = 0; i < 10; i++) expect((await api.post("/sessions", body)).status).toBe(201);
  });
});

describe("recordings", () => {
  it("lists files that nobody has indexed yet", async () => {
    expect((await api.get("/recordings")).body).toEqual([
      expect.objectContaining({
        id: "small",
        service: "inventory",
        messageCount: 86,
        broken: [],
        latestSession: null,
      }),
    ]);
    await Promise.all([api.get("/recordings"), api.get("/recordings")]);
    expect(api.recordings).toHaveLength(1);
  });

  it("leaves out files that are not recordings, and rows without a file", async () => {
    await writeFile(join(api.directory, "broken.ndjson.gz"), "not gzip");
    api.recordings.push({ ...({} as Recording), id: "deleted" });
    expect((await api.get("/recordings")).body.map((r: Recording) => r.id)).toEqual(["small"]);
  });

  it("shows what searches found out about a recording", async () => {
    api.addSession({ violation, status: "DONE" });
    api.addSession({ violation, status: "SHRINKING" });
    api.addSession({ recordingUri: "file:///recordings/other.ndjson.gz", status: "ERROR" });
    const { body } = await api.get("/recordings");
    expect(body[0]).toMatchObject({
      broken: [{ invariant: "stock-not-negative", description: violation.description }],
      latestSession: { id: "ses_20000000", status: "SHRINKING" },
    });
  });

  it("describes every message in brief, with duplicates marked", async () => {
    const { body } = await api.get("/recordings/small");
    const { types, messages } = body as RecordingDetails;
    expect(messages).toHaveLength(86);
    const duplicates = messages.filter(([, , duplicate]) => duplicate);
    expect(duplicates.map(([seq, type]) => [seq, types[type]])).toEqual([
      [36, "payment.completed"],
    ]);
  });

  it.each(["/recordings/nope", "/recordings/..%2f..%2fsecret", "/recordings/nope/messages"])(
    "answers 404 for %s",
    async (path) => {
      const { status, body } = await api.get(path);
      expect(status).toBe(404);
      expect(body.error).toBe("There is no such recording");
    },
  );
});

describe("messages", () => {
  const seqs = async (query: string) => {
    const { body } = await api.get(`/recordings/small/messages${query}`);
    return { total: body.total, seqs: body.messages.map((m: { seq: number }) => m.seq) };
  };

  it("are paged", async () => {
    expect(await seqs("?offset=80&limit=4")).toEqual({ total: 86, seqs: [81, 82, 83, 84] });
    expect(await seqs("?offset=500")).toEqual({ total: 86, seqs: [] });
  });

  it("can be filtered by type, entity and duplicates", async () => {
    expect(await seqs("?entity=order-0003")).toEqual({ total: 3, seqs: [15, 35, 36] });
    expect(await seqs("?entity=SKU:sku-0002&type=inventory.restocked")).toEqual({
      total: 1,
      seqs: [7],
    });
    expect(await seqs("?duplicates=true")).toEqual({ total: 1, seqs: [36] });
  });

  it.each(["?limit=0", "?limit=501", "?offset=-1", "?offset=x", "?type=nope", "?duplicates=1"])(
    "rejects %s",
    async (query) => {
      const { status, body } = await api.get(`/recordings/small/messages${query}`);
      expect(status).toBe(400);
      expect(body.error).toEqual(expect.any(String));
    },
  );
});

describe("starting and cancelling", () => {
  it("publishes a start command, and the session can be opened at once", async () => {
    const { status, body } = await api.post("/sessions", {
      recordingId: "small",
      invariant: "stock-not-negative",
      slice: false,
    });
    expect(status).toBe(201);
    expect(api.commands).toEqual([
      {
        type: "start",
        sessionId: body.id,
        recordingUri: expect.stringMatching(/^file:.*small\.ndjson\.gz$/),
        invariant: "stock-not-negative",
        slice: false,
        cache: true,
      },
    ]);
    expect((await api.get(`/sessions/${body.id}`)).body).toMatchObject({
      status: "QUEUED",
      recordingId: "small",
    });
  });

  it.each([
    [404, { recordingId: "nope", invariant: "stock-not-negative" }],
    [400, { recordingId: "small", invariant: "toString" }],
    [400, { recordingId: "small" }],
    [400, { recordingId: "small", invariant: "stock-not-negative", extra: 1 }],
    [400, []],
  ])("answers %i to %j, and starts nothing", async (expected, body) => {
    expect((await api.post("/sessions", body)).status).toBe(expected);
    expect(api.commands).toEqual([]);
  });

  it("cancels a running session, but not one that has ended", async () => {
    const running = api.addSession({ status: "SHRINKING" });
    const ended = api.addSession({ status: "DONE", endedAt: new Date() });
    expect((await api.post(`/sessions/${running.sessionId}/cancel`)).status).toBe(202);
    expect((await api.post(`/sessions/${ended.sessionId}/cancel`)).status).toBe(409);
    expect((await api.post("/sessions/nope/cancel")).status).toBe(404);
    expect(api.commands).toEqual([{ type: "cancel", sessionId: running.sessionId }]);
    expect((await api.get(`/sessions/${running.sessionId}`)).body.cancelling).toBe(true);
  });
});

describe("sessions", () => {
  it("are listed newest first, for one recording if asked", async () => {
    api.addSession({});
    api.addSession({ recordingUri: "file:///recordings/other.ndjson.gz" });
    api.addSession({});
    const ids = async (query: string) =>
      (await api.get(`/sessions${query}`)).body.map((s: { id: string }) => s.id);
    expect(await ids("")).toEqual(["ses_30000000", "ses_20000000", "ses_10000000"]);
    expect(await ids("?recordingId=small")).toEqual(["ses_30000000", "ses_10000000"]);
  });

  it("count what was replayed and what was not", async () => {
    const outcome = { verdict: "PASS", handled: 1, timedOut: false, durationMs: 1 } as const;
    const replay = { hash: "h", messageCount: 1, published: true, phase: "shrink" } as const;
    api.replays.push(
      { ...replay, jobId: "a", round: 3, index: 0, verdict: { outcome, source: "replay" } },
      { ...replay, jobId: "b", round: 4, index: 0, verdict: { outcome, source: "cache" } },
      { ...replay, jobId: "c", round: 4, index: 1, verdict: { outcome, source: "repeat" } },
      { ...replay, jobId: "d", round: 4, index: 2 },
    );
    const { sessionId } = api.addSession({ status: "SHRINKING", remaining: [1, 2, 3] });
    expect((await api.get(`/sessions/${sessionId}`)).body).toMatchObject({
      round: 2,
      remainingCount: 3,
      counts: { replayed: 1, cached: 1, repeated: 1, running: 0 },
    });
  });

  it("offer the minimal messages as a recording that can be replayed", async () => {
    const all = await readRecording(new LocalStorage("."), new URL(`file:///${fixture}`).href);
    const messages = all.filter(({ seq }) => [7, 15, 35, 36].includes(seq));
    const { sessionId } = api.addSession({
      status: "DONE",
      result: { violation, messages, states: [], notes: [] },
    });
    const response = await fetch(`${api.base}/sessions/${sessionId}/reproduction`);
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=small-10000000-minimal.ndjson.gz",
    );
    const file = Buffer.from(await response.arrayBuffer());
    const storage = { read: () => Readable.from([file]), write: async () => "" };
    expect(await readRecording(storage, "download")).toEqual(messages);

    const unfinished = api.addSession({ status: "SHRINKING" });
    expect((await api.get(`/sessions/${unfinished.sessionId}/reproduction`)).status).toBe(409);
  });
});

describe("live progress", () => {
  const events = async function* (response: Response): AsyncGenerator<SessionEvent> {
    let text = "";
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const parts = text.split("\n\n");
      text = parts.pop()!;
      for (const part of parts) if (part.startsWith("data: ")) yield JSON.parse(part.slice(6));
    }
  };

  it("sends the state at once, then after each change, and stops at the end", async () => {
    const session = api.addSession({ status: "CONFIRMING" });
    const response = await fetch(`${api.base}/sessions/${session.sessionId}/events`);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const stream = events(response);
    const next = async () => (await stream.next()).value as SessionEvent;

    expect(await next()).toMatchObject({ session: { status: "CONFIRMING" }, remaining: null });

    Object.assign(session, { status: "SHRINKING", remaining: [1, 2, 3] });
    api.changed();
    expect(await next()).toMatchObject({
      session: { status: "SHRINKING" },
      remaining: [1, 2, 3],
    });

    session.cancelRequested = true;
    api.changed();
    const cancelling = await next();
    expect(cancelling.session.cancelling).toBe(true);
    expect(cancelling).not.toHaveProperty("remaining"); // It did not change.

    Object.assign(session, { status: "CANCELLED", endedAt: new Date() });
    api.changed();
    expect((await next()).session.status).toBe("CANCELLED");
    expect((await stream.next()).done).toBe(true);
    expect(api.watchers.size).toBe(0);
  });

  it("stops watching when the browser goes away", async () => {
    const { sessionId } = api.addSession({ status: "SHRINKING" });
    const controller = new AbortController();
    const { signal } = controller;
    const response = await fetch(`${api.base}/sessions/${sessionId}/events`, { signal });
    await events(response).next().catch(() => {});
    controller.abort();
    await expect.poll(() => api.watchers.size).toBe(0);
  });
});

describe("protection from other websites", () => {
  it("refuses an unknown host name", async () => {
    const { port } = new URL(api.base);
    const status = await new Promise((resolve, reject) =>
      request(
        { port, host: "127.0.0.1", path: "/api/recordings", headers: { host: "evil.example" } },
        (response) => resolve(response.resume().statusCode),
      )
        .on("error", reject)
        .end(),
    );
    expect(status).toBe(403);
  });

  it("answers health checks under any address, with nothing in them", async () => {
    const health = new URL("/healthz", api.base);
    const answer = await new Promise<[number | undefined, unknown]>((resolve) =>
      request(health, { headers: { host: "10.244.0.7:8080" } }, async (response) =>
        resolve([response.statusCode, await json(response)]),
      ).end(),
    );
    expect(answer).toEqual([200, { status: "ok" }]);
  });

  it("refuses a form-like request, which browsers send without asking", async () => {
    const { sessionId } = api.addSession({ status: "SHRINKING" });
    expect((await api.post(`/sessions/${sessionId}/cancel`, {}, "text/plain")).status).toBe(415);
    expect(api.commands).toEqual([]);
  });

  it("answers a body that is not JSON without details of the server", async () => {
    const response = await fetch(`${api.base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("node_modules");
  });
});
