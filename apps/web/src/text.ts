import type {
  CapturedDelivery,
  EventType,
  RecordingDetails,
  SessionDetails,
  Status,
} from "@rewind/api/types";

// Everything the screens say that depends on data.

const numbers = new Intl.NumberFormat("en");
export const count = (n: number) => numbers.format(n);
export const plural = (n: number, one: string, many = `${one}s`) =>
  `${count(n)} ${n === 1 ? one : many}`;

/** `payment.completed` becomes "Payment completed". */
export function typeName(type: EventType): string {
  const words = type.replace(".", " ");
  return words[0]!.toUpperCase() + words.slice(1);
}

export function describeMessage({ payload }: Pick<CapturedDelivery, "payload">): string {
  const parts: string[] = [];
  if ("qty" in payload) parts.push(`${count(payload.qty)} × ${payload.sku}`);
  else parts.push(payload.sku);
  if ("orderId" in payload) parts.push(`for ${payload.orderId}`);
  return parts.join(" ");
}

const stateNames: Record<string, string> = { onHand: "On hand", reserved: "Reserved" };
export const stateName = (key: string) => stateNames[key] ?? key;

const statusNames: Record<Status, string> = {
  QUEUED: "Waiting",
  CONFIRMING: "Checking",
  SHRINKING: "Searching",
  VERIFYING: "Verifying",
  DONE: "Cause found",
  NOT_REPRODUCED: "Not reproduced",
  FLAKY: "Inconsistent",
  CANCELLED: "Cancelled",
  ERROR: "Failed",
};
export const statusName = (status: Status) => statusNames[status];

/** What is happening, or how it ended: one headline and one explanation. */
export function explain(
  session: SessionDetails,
  total: number | undefined,
): { title: string; detail: string } {
  const { status, violation, result, remainingCount, reason } = session;
  if (session.cancelling)
    return { title: "Cancelling the search", detail: "Replays that are running are being stopped." };
  const ofTotal = total === undefined ? "" : ` of ${count(total)}`;
  switch (status) {
    case "QUEUED":
      return { title: "Waiting to start", detail: "Another search may still be running." };
    case "CONFIRMING":
      return {
        title: "Checking that it fails again",
        detail: "Rewind replays the whole recording first, to make sure that the rule breaks.",
      };
    case "SHRINKING":
      return {
        title: `${count(remainingCount ?? total ?? 0)}${ofTotal} messages could be the cause`,
        detail: `${violation ? `${sentence(violation.description)} ` : ""}Rewind replays smaller and smaller groups, and drops the messages that make no difference.`,
      };
    case "VERIFYING":
      return {
        title: `Checking the last ${plural(remainingCount ?? 0, "message")}`,
        detail: "Rewind replays them several times, to be sure that they always break the rule.",
      };
    case "DONE": {
      const found = result?.messages.length ?? 0;
      return {
        title: `${count(found)}${ofTotal} messages ${found === 1 ? "is" : "are"} enough to break it`,
        detail: `${result ? `${sentence(result.violation.description)} ` : ""}Without any one of these messages, it does not happen.`,
      };
    }
    case "NOT_REPRODUCED":
      return {
        title: "This recording does not break the rule",
        detail: reason ? sentence(reason) : "Replaying all of its messages did not fail.",
      };
    case "FLAKY":
      return {
        title: "The failure comes and goes",
        detail: reason
          ? sentence(reason)
          : "The same messages failed in one replay and passed in another, so no cause can be proven.",
      };
    case "CANCELLED":
      return { title: "The search was cancelled", detail: "You can start it again at any time. Results so far are reused." };
    case "ERROR":
      return {
        title: "The search failed",
        detail: reason ? sentence(reason) : "Rewind could not finish it.",
      };
  }
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

const dateTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
const timeOnly = new Intl.DateTimeFormat("en", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
});
export const when = (iso: string) => dateTime.format(new Date(iso));
export const time = (iso: string) => timeOnly.format(new Date(iso));

/** 65 seconds are "1 min 5 s". */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const [h, min, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  const parts = [h && `${h} h`, min && `${min} min`, !h && (s || !min) && `${s} s`];
  return parts.filter(Boolean).join(" ");
}

export function countTypes({ types, messages }: Pick<RecordingDetails, "types" | "messages">) {
  const totals = types.map(() => 0);
  let duplicates = 0;
  for (const [, type, duplicate] of messages) {
    totals[type]!++;
    duplicates += duplicate;
  }
  return { duplicates, types: types.map((type, index) => ({ type, total: totals[index]! })) };
}
