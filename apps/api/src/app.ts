import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { EVENT_TYPES, type Command } from "@rewind/contracts";
import type { SharedState } from "@rewind/queue";
import { isFinal, type Recording, type Session, type Store } from "@rewind/store";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import { z } from "zod";
import type { Catalog } from "./catalog.js";
import { streamSession } from "./events.js";
import type { ApiError, InvariantInfo } from "./types.js";
import {
  describeRecording,
  describeSession,
  pageOf,
  recordingIdOf,
  summariseRecording,
  summariseSession,
} from "./views.js";

/**
 * How much all visitors together may use, for when strangers can open the app.
 * They count together because there are no accounts to tell visitors apart.
 */
export interface Limits {
  /** Searches that wait or run. */
  unfinished: number;
  /** Searches started within the last hour. */
  perHour: number;
  /** Open connections that watch a search. */
  watchers: number;
}
const UNLIMITED: Limits = { unfinished: Infinity, perHour: Infinity, watchers: Infinity };

export interface AppOptions {
  store: Pick<
    Store,
    "session" | "sessions" | "sessionCounts" | "addSession" | "requestCancel" | "replays" | "attempts"
  >;
  catalog: Pick<Catalog, "list" | "find" | "deliveries" | "uri">;
  state: Pick<SharedState, "watchProgress">;
  /** Resolves once RabbitMQ has the command. */
  send(command: Command): Promise<void>;
  invariants: InvariantInfo[];
  /** Host names under which the app may be opened. */
  allowedHosts: readonly string[];
  limits?: Limits;
  /** The built web app. */
  webDirectory?: string;
  /** How often live progress is refreshed even if nothing is heard. */
  refreshMs?: number;
}

/** How far back the lists look. */
const SESSION_LIMIT = 500;

/** An error whose message the user may see. */
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const messageQuery = z.object({
  type: z.enum(EVENT_TYPES).optional(),
  entity: z.string().max(200).optional(),
  duplicates: z.enum(["true", "false"]).default("false").transform((text) => text === "true"),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const sessionQuery = z.object({ recordingId: z.string().optional() });

export function createApp(options: AppOptions): Express {
  const { store, catalog, invariants, limits = UNLIMITED } = options;
  let watchers = 0;
  let starting: Promise<unknown> = Promise.resolve();
  const newSession = z.strictObject({
    recordingId: z.string().min(1),
    invariant: z.enum(invariants.map(({ name }) => name) as [string, ...string[]]),
    slice: z.boolean().default(true),
    cache: z.boolean().default(true),
  });

  async function findRecording(id: string): Promise<Recording> {
    const recording = await catalog.find(id);
    if (!recording) throw new HttpError(404, "There is no such recording");
    return recording;
  }
  async function findSession(id: string): Promise<Session> {
    const session = await store.session(id);
    if (!session) throw new HttpError(404, "There is no such session");
    return session;
  }

  async function assertMayStart(): Promise<void> {
    if (limits.unfinished === Infinity && limits.perHour === Infinity) return;
    const { unfinished, lastHour } = await store.sessionCounts();
    if (unfinished >= limits.unfinished)
      throw new HttpError(429, "Too many searches are waiting. Try again when one has ended");
    if (lastHour >= limits.perHour)
      throw new HttpError(429, "There were too many searches in the last hour. Try again later");
  }

  const api = express.Router();
  api.use(express.json({ limit: "10kb" }));

  api.get("/invariants", (_, response) => void response.json(invariants));

  api.get("/recordings", async (_, response) => {
    const [recordings, sessions] = [await catalog.list(), await store.sessions(SESSION_LIMIT)];
    response.json(recordings.map((recording) => summariseRecording(recording, sessions)));
  });

  api.get("/recordings/:id", async (request, response) => {
    const recording = await findRecording(request.params.id);
    const deliveries = await catalog.deliveries(recording.id);
    response.json(describeRecording(recording, deliveries, await store.sessions(SESSION_LIMIT)));
  });

  api.get("/recordings/:id/messages", async (request, response) => {
    const filter = messageQuery.parse(request.query);
    const { id } = await findRecording(request.params.id);
    response.json(pageOf(await catalog.deliveries(id), filter));
  });

  api.get("/sessions", async (request, response) => {
    const { recordingId } = sessionQuery.parse(request.query);
    const sessions = (await store.sessions(SESSION_LIMIT)).map(summariseSession);
    response.json(sessions.filter((s) => !recordingId || s.recordingId === recordingId));
  });

  api.post("/sessions", async (request, response) => {
    const { recordingId, invariant, slice, cache } = newSession.parse(request.body);
    const recording = await findRecording(recordingId);
    const sessionId = `ses_${randomUUID()}`;
    const recordingUri = catalog.uri(recording.id);
    const session = { sessionId, recordingUri, invariant, slice, cache };
    // One after another, so that two at once cannot both take the last place.
    const start = starting.then(async () => {
      await assertMayStart();
      await options.send({ type: "start", ...session });
      // The coordinator does this too. Doing it here means that the session can be
      // opened as soon as the browser has its ID.
      await store.addSession(session);
    });
    starting = start.catch(() => {});
    await start;
    response.status(201).json({ id: sessionId });
  });

  api.get("/sessions/:id", async (request, response) => {
    const session = await findSession(request.params.id);
    const { sessionId } = session;
    const replays = await store.replays(sessionId);
    response.json(describeSession(session, replays, await store.attempts(sessionId)));
  });

  api.get("/sessions/:id/events", async (request, response) => {
    const { sessionId } = await findSession(request.params.id);
    const { state, refreshMs } = options;
    if (watchers >= limits.watchers)
      throw new HttpError(503, "Too many people are watching. Try again later");
    watchers++;
    try {
      await streamSession({ sessionId, store, state, request, response, refreshMs });
    } finally {
      watchers--;
    }
  });

  api.post("/sessions/:id/cancel", async (request, response) => {
    const { sessionId, status } = await findSession(request.params.id);
    if (isFinal(status)) throw new HttpError(409, "The session has already ended");
    await options.send({ type: "cancel", sessionId });
    await store.requestCancel(sessionId);
    response.status(202).json({ id: sessionId });
  });

  /** A recording of only the minimal messages, which can be replayed as it is. */
  api.get("/sessions/:id/reproduction", async (request, response) => {
    const { sessionId, result, recordingUri } = await findSession(request.params.id);
    if (!result) throw new HttpError(409, "The session has no result");
    const name = `${recordingIdOf(recordingUri)}-${sessionId.slice(4, 12)}-minimal.ndjson.gz`;
    response.attachment(name).type("application/gzip");
    const lines = result.messages.map((message) => `${JSON.stringify(message)}\n`);
    await pipeline(Readable.from(lines), createGzip(), response);
  });

  api.use(() => {
    throw new HttpError(404, "There is no such address");
  });

  const app = express();
  app.disable("x-powered-by");
  // Before the guard, because health checks use the container's own address.
  app.get("/healthz", (_, response) => void response.json({ status: "ok" }));
  app.use(guard(options.allowedHosts));
  app.use("/api", api);
  if (options.webDirectory) {
    const root = options.webDirectory;
    app.use("/assets", express.static(join(root, "assets"), { immutable: true, maxAge: "1y" }));
    app.use(express.static(root, { maxAge: 0 }));
    // Any other address is a screen of the web app.
    app.get("/{*path}", (_, response) => response.sendFile("index.html", { root }));
  }
  app.use(handleError);
  return app;
}

/**
 * There are no accounts, so the app trusts whoever can reach it. This keeps
 * other websites, open in the same browser, from being one of them.
 */
function guard(allowedHosts: readonly string[]): RequestHandler {
  return (request, response, next) => {
    response.set({
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    // Stops a hostile domain name that points to this machine.
    if (!allowedHosts.includes(request.hostname))
      throw new HttpError(403, "Open this app under its own address");
    // Browsers do not send JSON to another site without asking it first.
    if (request.method !== "GET" && request.method !== "HEAD" && !request.is("application/json"))
      throw new HttpError(415, "Send JSON");
    next();
  };
}

const handleError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) return next(error);
  const answer = (status: number, message: string) =>
    void response.status(status).json({ error: message } satisfies ApiError);
  if (error instanceof HttpError) return answer(error.status, error.message);
  if (error instanceof z.ZodError) return answer(400, z.prettifyError(error));
  // Express's own errors, such as a body that is not JSON.
  if (error.expose === true) return answer(error.status, error.message);
  console.error(error);
  answer(500, "Something went wrong on the server");
};
