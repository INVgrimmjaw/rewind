import type {
  CapturedDelivery,
  EventType,
  State,
  Violation,
} from "@rewind/contracts";
import type { SessionResult, Status } from "@rewind/store";

// What the API sends. The web app imports these types, and no code.

export type { CapturedDelivery, EventType, State, Status, Violation };

export interface InvariantInfo {
  name: string;
  description: string;
}

export interface RecordingSummary {
  id: string;
  service: string;
  messageCount: number;
  startedAt: string;
  endedAt: string;
  /** Violations that earlier searches confirmed. */
  broken: { invariant: string; description: string }[];
  latestSession: { id: string; status: Status } | null;
}

/** Every message in as little space as possible, to draw them all at once. */
export interface RecordingDetails extends RecordingSummary {
  types: EventType[];
  /** `[seq, index in types, 1 if the message was delivered before]` */
  messages: [seq: number, type: number, duplicate: 0 | 1][];
  /** Newest first. */
  sessions: SessionSummary[];
}

export interface TimelineMessage extends CapturedMessage {
  /** The same message was delivered before. */
  duplicate: boolean;
}
type CapturedMessage = Pick<
  CapturedDelivery,
  "seq" | "type" | "messageId" | "receivedAt" | "entities" | "payload"
>;

export interface MessagePage {
  /** How many messages match the filter. */
  total: number;
  messages: TimelineMessage[];
}

export interface SessionSummary {
  id: string;
  recordingId: string;
  invariant: string;
  status: Status;
  slice: boolean;
  startedAt: string | null;
  endedAt: string | null;
}

/** Everything about a session except which messages are left. */
export interface SessionDetails extends SessionSummary {
  /** Whether a cancellation was asked for. It may take a moment. */
  cancelling: boolean;
  violation: Violation | null;
  remainingCount: number | null;
  /** The round of ddmin that is running. Null before the first one. */
  round: number | null;
  counts: {
    /** Replays that finished. */
    replayed: number;
    /** Answered by an identical candidate earlier in this session. */
    repeated: number;
    /** Answered by an earlier session. */
    cached: number;
    running: number;
  };
  /** Why the session ended without a result. */
  reason: string | null;
  result: SessionResult | null;
}

/** Sent over SSE. `remaining` is left out if it is the same as last time. */
export interface SessionEvent {
  session: SessionDetails;
  remaining?: number[] | null;
}

export interface ApiError {
  error: string;
}
