import type {
  ApiError,
  InvariantInfo,
  MessagePage,
  RecordingDetails,
  RecordingSummary,
  SessionDetails,
} from "@rewind/api/types";
import { useEffect, useState } from "react";

/** An answer from the API that is not a success. */
export class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, init);
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new Error("Rewind does not answer. Check that it is still running.");
  }
  if (response.ok) return (await response.json()) as T;
  const body = (await response.json().catch(() => ({}))) as Partial<ApiError>;
  throw new RequestError(response.status, body.error ?? `The server answered ${response.status}`);
}

const post = <T>(path: string, body: unknown) =>
  call<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const at = encodeURIComponent;

export interface NewSession {
  recordingId: string;
  invariant: string;
  slice: boolean;
  cache: boolean;
}

export const api = {
  invariants: (signal: AbortSignal) => call<InvariantInfo[]>("/invariants", { signal }),
  recordings: (signal: AbortSignal) => call<RecordingSummary[]>("/recordings", { signal }),
  recording: (id: string, signal: AbortSignal) =>
    call<RecordingDetails>(`/recordings/${at(id)}`, { signal }),
  messages: (id: string, query: URLSearchParams, signal: AbortSignal) =>
    call<MessagePage>(`/recordings/${at(id)}/messages?${query}`, { signal }),
  session: (id: string) => call<SessionDetails>(`/sessions/${at(id)}`),
  start: (session: NewSession) => post<{ id: string }>("/sessions", session),
  cancel: (id: string) => post<{ id: string }>(`/sessions/${at(id)}/cancel`, {}),
  eventsUrl: (id: string) => `/api/sessions/${at(id)}/events`,
  downloadUrl: (id: string) => `/api/sessions/${at(id)}/reproduction`,
};

export interface Loaded<T> {
  /** The last answer. It stays while a newer one is loading. */
  data?: T;
  error?: Error;
  loading: boolean;
  retry: () => void;
}

/** Loads when the key changes. A key of null loads nothing. */
export function useLoad<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>,
): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({
    loading: true,
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (key === null) return;
    const controller = new AbortController();
    setState(({ data }) => ({ ...(data !== undefined && { data }), loading: true }));
    load(controller.signal).then(
      (data) => controller.signal.aborted || setState({ data, loading: false }),
      (error) => controller.signal.aborted || setState({ error, loading: false }),
    );
    return () => controller.abort();
    // `load` is a new function every time. The key says what it loads.
  }, [key, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}
