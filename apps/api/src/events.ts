import type { SharedState } from "@rewind/queue";
import { isFinal, type Store } from "@rewind/store";
import type { Request, Response } from "express";
import type { SessionEvent } from "./types.js";
import { describeSession } from "./views.js";

interface StreamOptions {
  sessionId: string;
  store: Pick<Store, "session" | "replays" | "attempts">;
  state: Pick<SharedState, "watchProgress">;
  request: Request;
  response: Response;
  refreshMs?: number | undefined;
}

/** At most this often, however fast verdicts arrive. */
const MIN_INTERVAL_MS = 200;

/**
 * Sends a session's whole state now and after every change, until it ends.
 *
 * What is sent always comes from PostgreSQL. A message from Redis only means
 * that it is worth looking, and we also look regularly. So a lost message delays
 * the display, but can never make it wrong.
 */
export async function streamSession({
  sessionId,
  store,
  state,
  request,
  response,
  refreshMs = 2_000,
}: StreamOptions): Promise<void> {
  let open = true;
  let wake = () => {};
  let changed = true;
  const look = () => {
    changed = true;
    wake();
  };
  const closed = () => {
    open = false;
    wake();
  };
  request.on("close", closed);
  response.on("close", closed);
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  // Watching starts before the first look, so that nothing falls in between.
  const watching = state.watchProgress(sessionId, look).catch(() => () => {});
  const timer = setInterval(look, refreshMs);
  let sentRemaining: string | undefined;
  let sentSession: string | undefined;
  try {
    while (open) {
      changed = false;
      const session = await store.session(sessionId);
      if (!session || !open) break;
      const replays = await store.replays(sessionId);
      const details = describeSession(session, replays, await store.attempts(sessionId));
      const remaining = JSON.stringify(session.remaining);
      const event: SessionEvent = { session: details };
      if (remaining !== sentRemaining) event.remaining = session.remaining;
      const text = JSON.stringify(details);
      // The browser would close an idle connection only after a long time, so
      // this also keeps the comment line for proxies in between.
      if (text === sentSession && remaining === sentRemaining) response.write(": still here\n\n");
      else response.write(`data: ${JSON.stringify(event)}\n\n`);
      [sentSession, sentRemaining] = [text, remaining];
      if (isFinal(session.status)) break;

      await new Promise((resolve) => setTimeout(resolve, MIN_INTERVAL_MS));
      if (!changed && open) await new Promise<void>((resolve) => (wake = resolve));
    }
  } finally {
    clearInterval(timer);
    (await watching)();
    response.end();
  }
}
