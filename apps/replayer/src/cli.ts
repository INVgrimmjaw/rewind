import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { LocalStorage, readRecording } from "@rewind/recordings";
import { replayDeliveries, selectSeqs } from "./replay.js";

const usage = `Usage: npm run replay -- <recording> [options]

  <recording>          Path or file:// URI of an .ndjson.gz recording
  --seqs 12,57,1841    Replay only these messages, in recorded order
  --invariant <name>   Default: stock-not-negative
  --timeout-ms <ms>    Default: 30000, plus 100 for each message

Exit code: 0 PASS, 1 FAIL, 2 UNRESOLVED, 3 no verdict because of an error`;

const exitCodes = { PASS: 0, FAIL: 1, UNRESOLVED: 2 };

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      seqs: { type: "string" },
      invariant: { type: "string", default: "stock-not-negative" },
      "timeout-ms": { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  const [path] = positionals;
  if (values.help || !path || positionals.length > 1) throw new Error(usage);

  const uri = path.startsWith("file:") ? path : pathToFileURL(path).href;
  const recorded = await readRecording(new LocalStorage("."), uri);
  const deliveries =
    values.seqs === undefined
      ? recorded
      : selectSeqs(recorded, values.seqs.split(",").map((seq) => wholeNumber("--seqs", seq)));

  const result = await replayDeliveries({
    deliveries,
    invariant: values.invariant,
    // The default matches deploy/compose/compose.yaml.
    databaseUrl:
      process.env.REPLAY_DATABASE_URL ??
      "postgres://replay:rewind-local@localhost:15432/replay",
    ...(values["timeout-ms"] !== undefined && {
      timeoutMs: wholeNumber("--timeout-ms", values["timeout-ms"]),
    }),
  });
  console.log(result.verdict);
  if (result.reason) console.log(`At seq ${result.seq}: ${result.reason}`);
  console.log(`Handled ${result.handled} of ${deliveries.length} messages`);
  process.exitCode = exitCodes[result.verdict];
} catch (error) {
  // A refused connection is an AggregateError with a code but no message.
  const { message, code } = error as NodeJS.ErrnoException;
  console.error(message || (code === "ECONNREFUSED" ? "Cannot connect to PostgreSQL" : error));
  process.exitCode = 3;
}

function wholeNumber(name: string, text: string): number {
  if (!/^\d+$/.test(text.trim())) throw new Error(`${name} needs whole numbers, not "${text}"`);
  return Number(text);
}
