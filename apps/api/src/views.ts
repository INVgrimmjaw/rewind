import type { CapturedDelivery, EventType } from "@rewind/contracts";
import type { Attempt, Recording, SavedReplay, Session } from "@rewind/store";
import type {
  MessagePage,
  RecordingDetails,
  RecordingSummary,
  SessionDetails,
  SessionSummary,
} from "./types.js";

/** Rounds before this one confirm, shorten and slice. */
const FIRST_DDMIN_ROUND = 3;

/** Sessions name a file, recordings are listed by the name without extension. */
export function recordingIdOf(uri: string): string {
  return decodeURIComponent(uri.split("/").at(-1)!).replace(/\.ndjson\.gz$/, "");
}

/** `sessions` must be sorted, newest first. */
export function summariseRecording(
  { id, service, messageCount, startedAt, endedAt }: Recording,
  sessions: readonly Session[],
): RecordingSummary {
  const own = sessions.filter((session) => recordingIdOf(session.recordingUri) === id);
  const broken = new Map<string, RecordingSummary["broken"][number]>();
  for (const { invariant, violation } of own)
    if (violation)
      broken.set(`${invariant} ${violation.key}`, {
        invariant,
        description: violation.description,
      });
  const [latest] = own;
  return {
    id,
    service,
    messageCount,
    startedAt,
    endedAt,
    broken: [...broken.values()],
    latestSession: latest ? { id: latest.sessionId, status: latest.status } : null,
  };
}

export function describeRecording(
  recording: Recording,
  deliveries: readonly CapturedDelivery[],
  sessions: readonly Session[],
): RecordingDetails {
  const types: EventType[] = [];
  const repeated = duplicatesIn(deliveries);
  const messages = deliveries.map(({ seq, type }): RecordingDetails["messages"][number] => {
    if (!types.includes(type)) types.push(type);
    return [seq, types.indexOf(type), repeated.has(seq) ? 1 : 0];
  });
  return {
    ...summariseRecording(recording, sessions),
    types,
    messages,
    sessions: sessions
      .filter((session) => recordingIdOf(session.recordingUri) === recording.id)
      .map(summariseSession),
  };
}

export interface MessageFilter {
  type?: EventType | undefined;
  /** An exact entity, such as `sku:A`, or part of one. */
  entity?: string | undefined;
  duplicates: boolean;
  offset: number;
  limit: number;
}

export function pageOf(
  deliveries: readonly CapturedDelivery[],
  { type, entity, duplicates, offset, limit }: MessageFilter,
): MessagePage {
  const repeated = duplicatesIn(deliveries);
  const wanted = entity?.toLowerCase();
  const matching = deliveries.filter(
    (delivery) =>
      (!type || delivery.type === type) &&
      (!wanted || delivery.entities.some((e) => e.toLowerCase().includes(wanted))) &&
      (!duplicates || repeated.has(delivery.seq)),
  );
  return {
    total: matching.length,
    messages: matching
      .slice(offset, offset + limit)
      .map(({ seq, type, messageId, receivedAt, entities, payload }) => ({
        seq,
        type,
        messageId,
        receivedAt,
        entities,
        payload,
        duplicate: repeated.has(seq),
      })),
  };
}

export function summariseSession(session: Session): SessionSummary {
  const { sessionId, recordingUri, invariant, status, slice, startedAt, endedAt } = session;
  return {
    id: sessionId,
    recordingId: recordingIdOf(recordingUri),
    invariant,
    status,
    slice,
    startedAt: startedAt?.toISOString() ?? null,
    endedAt: endedAt?.toISOString() ?? null,
  };
}

export function describeSession(
  session: Session,
  replays: readonly SavedReplay[],
  attempts: readonly Attempt[],
): SessionDetails {
  const from = (source: string) => replays.filter((r) => r.verdict?.source === source).length;
  const rounds = replays.filter((r) => r.phase === "shrink").map((r) => r.round);
  return {
    ...summariseSession(session),
    cancelling: session.cancelRequested && session.endedAt === null,
    violation: session.violation,
    remainingCount: session.remaining?.length ?? null,
    round: rounds.length > 0 ? Math.max(...rounds) - FIRST_DDMIN_ROUND + 1 : null,
    counts: {
      replayed: from("replay"),
      repeated: from("repeat"),
      cached: from("cache"),
      running: session.endedAt ? 0 : runningJobs(replays, attempts),
    },
    reason: session.reason,
    result: session.result,
  };
}

/** Jobs with an unfinished attempt. A killed worker's attempt never finishes. */
function runningJobs(replays: readonly SavedReplay[], attempts: readonly Attempt[]): number {
  const answered = new Set(replays.filter((r) => r.verdict).map((r) => r.jobId));
  const open = attempts.filter((a) => a.end === null && !answered.has(a.jobId));
  return new Set(open.map((a) => a.jobId)).size;
}

/** The seqs of messages whose ID was already delivered earlier. */
function duplicatesIn(deliveries: readonly CapturedDelivery[]): Set<number> {
  const seen = new Set<string>();
  const repeated = new Set<number>();
  for (const { seq, messageId } of deliveries) {
    if (seen.has(messageId)) repeated.add(seq);
    seen.add(messageId);
  }
  return repeated;
}
