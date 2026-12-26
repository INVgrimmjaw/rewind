import type { Attempt, SavedReplay, Session } from "@rewind/store";

/** What a session did, counted from what is saved. */
export function countsOf(replays: readonly SavedReplay[], attempts: readonly Attempt[]) {
  const from = (source: string) => replays.filter((r) => r.verdict?.source === source).length;
  return {
    candidates: replays.length,
    /** Finished replays. */
    replayed: from("replay"),
    /** Answered by an identical candidate earlier in the session. */
    repeated: from("repeat"),
    /** Answered by an earlier session. */
    cached: from("cache"),
    /** Never answered, because the job failed too often. */
    infrastructure: from("infrastructure"),
    /** Not needed any more before they had a verdict. */
    cancelled: replays.filter((r) => !r.verdict).length,
    /** Every time a worker started a job, including those it did not finish. */
    attempts: attempts.length,
  };
}

/** A session's outcome, for the terminal. */
export function summarise(
  { result, reason, startedAt, endedAt }: Session,
  replays: readonly SavedReplay[],
  attempts: readonly Attempt[],
): string {
  const lines: string[] = [];
  if (reason) lines.push(reason);
  if (result) {
    const { violation, messages, states, notes } = result;
    lines.push(`${messages.length} messages, in this order, lead to: ${violation.description}`, "");
    for (const [i, { seq, type, messageId, entities }] of messages.entries()) {
      const after = Object.entries(states[i] ?? {}).map(([name, value]) => `${name} ${value}`);
      lines.push(
        `  seq ${String(seq).padStart(6)}  ${type.padEnd(20)} ${messageId}  ${entities.join(" ")}  -> ${after.join(", ")}`,
      );
    }
    lines.push("", ...notes.map((note) => `Note: ${note}`));
  }
  const n = countsOf(replays, attempts);
  const seconds =
    startedAt && endedAt ? ` in ${((+endedAt - +startedAt) / 1000).toFixed(1)} s` : "";
  lines.push(
    `${n.replayed} replays${seconds}. ${n.candidates} candidates: ${n.repeated} repeats, ` +
      `${n.cached} from the cache, ${n.cancelled} cancelled, ${n.infrastructure} could not be replayed`,
  );
  return lines.join("\n");
}
