import type { SessionDetails, SessionEvent, Status } from "@rewind/api/types";
import { useEffect, useState } from "react";
import { api, RequestError } from "./api.js";

const FINAL: readonly Status[] = ["DONE", "NOT_REPRODUCED", "FLAKY", "CANCELLED", "ERROR"];
export const isFinal = (status: Status) => FINAL.includes(status);

export interface LiveSession {
  session?: SessionDetails;
  /** The messages that may still matter. Null until the failure is confirmed. */
  remaining: number[] | null;
  /** The connection broke. What is shown may be old. */
  reconnecting: boolean;
  error?: Error;
}

export const initialSession: LiveSession = { remaining: null, reconnecting: false };

/** The API leaves out `remaining` if it is the same as last time. */
export function applyEvent(state: LiveSession, event: SessionEvent): LiveSession {
  return {
    session: event.session,
    remaining: event.remaining === undefined ? state.remaining : event.remaining,
    reconnecting: false,
  };
}

const RETRY_MS = 2_000;

/** Follows a session until it ends. After a reload it continues where it is. */
export function useSession(id: string): LiveSession {
  const [state, setState] = useState(initialSession);
  useEffect(() => {
    let source: EventSource;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const connect = () => {
      source = new EventSource(api.eventsUrl(id));
      source.onmessage = ({ data }) => {
        const event = JSON.parse(data) as SessionEvent;
        setState((previous) => applyEvent(previous, event));
        // Otherwise the browser would connect again when the server hangs up.
        if (isFinal(event.session.status)) source.close();
      };
      source.onerror = () => {
        setState((previous) => ({ ...previous, reconnecting: true }));
        // The browser retries a broken connection, but gives up on an error
        // from the server, and does not say which one it was.
        if (source.readyState === EventSource.CLOSED) void giveUpOrRetry();
      };
    };
    const giveUpOrRetry = async () => {
      try {
        await api.session(id);
      } catch (error) {
        if (stopped) return;
        if (error instanceof RequestError && error.status < 500)
          return setState((previous) => ({ ...previous, reconnecting: false, error }));
      }
      if (!stopped) timer = setTimeout(connect, RETRY_MS);
    };

    setState(initialSession);
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      source.close();
    };
  }, [id]);
  return state;
}
