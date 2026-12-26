import type { JobOutcome, State, Violation } from "@rewind/contracts";
import { cancellableDdmin } from "@rewind/ddmin";
import type { Phase } from "@rewind/store";

/** One replay that the search asks for. The same input asks for the same ones. */
export interface Candidate {
  phase: Phase;
  round: number;
  index: number;
  seqs: number[];
  /** The key of the violation to look for. Null accepts any. */
  expected: string | null;
  /** Must really be replayed, because repeating it is the point. */
  fresh: boolean;
  signal?: AbortSignal;
}

export interface Outcome extends JobOutcome {
  /** The replay never gave an answer. The verdict is only a stand-in. */
  infrastructure: boolean;
}

export type Replay = (candidate: Candidate) => Promise<Outcome>;

/** What the search needs to know about a recorded message. */
export interface Item {
  seq: number;
  entities: readonly string[];
}

export type ShrinkResult =
  | {
      status: "DONE";
      seqs: number[];
      violation: Violation;
      /** The state after each message of the result. */
      states: State[];
      notes: string[];
    }
  | { status: "NOT_REPRODUCED" | "FLAKY" | "ERROR"; reason: string };

export interface ShrinkOptions {
  recording: readonly Item[];
  /** Try the messages that share an entity with the failing one first. */
  slice: boolean;
  replay: Replay;
  onStatus?: (status: "CONFIRMING" | "SHRINKING" | "VERIFYING") => Promise<void>;
  /** Told which messages may still matter: all at first, then ever fewer. */
  onRemaining?: (seqs: number[], violation: Violation) => Promise<void>;
}

const REPEATS = 3;
const ROUND = { confirm: 0, shorten: 1, slice: 2 };

/**
 * Finds a 1-minimal set of messages that still breaks the invariant.
 *
 * It keeps no state of its own. To resume, call it again with a `replay` that
 * answers from saved verdicts: it then takes the same path to the same point.
 */
export async function shrink({
  recording,
  slice,
  replay,
  onStatus = async () => {},
  onRemaining = async () => {},
}: ShrinkOptions): Promise<ShrinkResult> {
  const all = recording.map(({ seq }) => seq);
  const notes: string[] = [];

  await onStatus("CONFIRMING");
  const confirmed = await repeat(replay, "confirm", ROUND.confirm, all, null);
  if ("status" in confirmed) return confirmed;
  const { outcomes } = confirmed;
  const variants = new Set(outcomes.map((o) => `${o.verdict} ${o.violation?.key} ${o.seq}`));
  if (variants.size > 1)
    return {
      status: "FLAKY",
      reason: `${REPEATS} replays of the same recording differed: ${outcomes.map(describe).join("; ")}`,
    };
  const { verdict, violation, seq: failedAt } = outcomes[0]!;
  if (verdict !== "FAIL" || !violation || failedAt === undefined)
    return { status: "NOT_REPRODUCED", reason: describe(outcomes[0]!) };

  const expected = violation.key;
  const once = (phase: "shorten" | "slice", seqs: number[]) =>
    replay({ phase, round: ROUND[phase], index: 0, seqs, expected, fresh: false });

  let current = all;
  await onRemaining(current, violation);
  await onStatus("SHRINKING");
  const shortened = all.filter((seq) => seq <= failedAt);
  if (shortened.length < all.length) {
    const outcome = await once("shorten", shortened);
    if (outcome.verdict === "FAIL" && outcome.seq === failedAt) {
      current = shortened;
      await onRemaining(current, violation);
    } else
      notes.push(
        `Without the messages after seq ${failedAt} the failure changed (${describe(outcome)}), so the full recording was searched`,
      );
  }

  if (slice) {
    const wanted = new Set(recording.find(({ seq }) => seq === failedAt)!.entities);
    const related = new Set(
      recording.filter(({ entities }) => entities.some((e) => wanted.has(e))).map((i) => i.seq),
    );
    const sliced = current.filter((seq) => related.has(seq));
    if (sliced.length < current.length) {
      const outcome = await once("slice", sliced);
      if (outcome.verdict === "FAIL") {
        current = sliced;
        await onRemaining(current, violation);
      } else
        notes.push(
          `The messages about ${[...wanted].join(" and ")} alone did not fail (${describe(outcome)}), so all ${current.length} were searched`,
        );
    }
  }

  let lastRound = 0;
  let unanswered = 0;
  const seqs = await cancellableDdmin(
    current,
    async (candidate, { round, index, signal }) => {
      lastRound = round;
      const outcome = await replay({
        phase: "shrink",
        round: ROUND.slice + round,
        index,
        seqs: [...candidate],
        expected,
        fresh: false,
        signal,
      });
      if (outcome.infrastructure) unanswered++;
      return outcome.verdict;
    },
    (remaining) => onRemaining([...remaining], violation),
  );
  if (unanswered > 0)
    notes.push(
      `${unanswered} ${unanswered === 1 ? "candidate" : "candidates"} could not be replayed and counted as UNRESOLVED, so the result may not be minimal`,
    );

  await onStatus("VERIFYING");
  const verifyRound = ROUND.slice + lastRound + 1;
  const verified = await repeat(replay, "verify", verifyRound, seqs, expected);
  if ("status" in verified) return verified;
  if (verified.outcomes.some((o) => o.verdict !== "FAIL"))
    return {
      status: "FLAKY",
      reason: `The result, seq ${seqs.join(", ")}, did not fail every time: ${verified.outcomes.map(describe).join("; ")}`,
    };
  // Describes the state after the minimal messages, not after the recording.
  const { violation: final = violation, states = [] } = verified.outcomes[0]!;
  return { status: "DONE", seqs, violation: final, states, notes };
}

/** Replays the same messages several times. "Could not replay" is an error. */
async function repeat(
  replay: Replay,
  phase: "confirm" | "verify",
  round: number,
  seqs: number[],
  expected: string | null,
): Promise<{ outcomes: Outcome[] } | { status: "ERROR"; reason: string }> {
  const outcomes = await Promise.all(
    Array.from({ length: REPEATS }, (_, index) =>
      replay({ phase, round, index, seqs, expected, fresh: true }),
    ),
  );
  const failed = outcomes.find((outcome) => outcome.infrastructure);
  if (!failed) return { outcomes };
  const what = phase === "confirm" ? "recording" : "result";
  return { status: "ERROR", reason: `Could not replay the ${what}: ${failed.reason}` };
}

function describe({ verdict, seq, reason }: Outcome): string {
  if (verdict === "PASS") return "PASS";
  return `${verdict} at seq ${seq ?? "?"}: ${reason ?? "no reason given"}`;
}
