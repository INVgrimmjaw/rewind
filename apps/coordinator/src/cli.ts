import { createHash, randomUUID } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Command } from "@rewind/contracts";
import { connectQueue, connectRedis, QUEUES } from "@rewind/queue";
import { buildImage } from "@rewind/replayer";
import { isFinal, Store, type Session, type Status } from "@rewind/store";
import type { Progress } from "./coordinator.js";
import { defaultEngine } from "./engine.js";
import { summarise } from "./summary.js";

const usage = `Usage:
  npm run rewind:up -- [--workers 4]       Start Rewind, or change the number of workers
  npm run shrink -- <recording> [options]  Find the messages that break the invariant
      --no-slice                           Search without slicing by entity first
      --no-cache                           Replay everything, even if an earlier session did
      --invariant <name>                   Default: stock-not-negative
      --detach                             Print the session ID and do not wait
  npm run shrink:watch -- <session>        Follow a session that is running
  npm run shrink:cancel -- <session>       Cancel it
  npm run rewind:down                      Remove the containers. Sessions are kept

Exit code: 0 if a session is DONE, 1 if it ended any other way, 3 for an error`;

const MAX_WORKERS = 8; // One database each, in replay-postgres-init.sql.
const engine = defaultEngine();

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options: {
      workers: { type: "string", default: "2" },
      slice: { type: "boolean", default: true },
      cache: { type: "boolean", default: true },
      invariant: { type: "string", default: "stock-not-negative" },
      detach: { type: "boolean", default: false },
    },
  });
  const [action, target, ...rest] = positionals;
  const needsTarget = action === "start" || action === "watch" || action === "cancel";
  if (rest.length > 0 || needsTarget !== (target !== undefined)) throw new Error(usage);

  if (action === "up") await up(values.workers);
  else if (action === "down") await engine.down();
  else if (action === "start") {
    const sessionId = `ses_${randomUUID()}`;
    const recordingUri = await importRecording(target!);
    const { invariant, slice, cache } = values;
    await send({ type: "start", sessionId, recordingUri, invariant, slice, cache });
    console.log(`Session ${sessionId}`);
    if (!values.detach) await watch(sessionId);
  } else if (action === "watch") await watch(target!);
  else if (action === "cancel") {
    await send({ type: "cancel", sessionId: target! });
    await watch(target!);
  } else throw new Error(usage);
} catch (error) {
  // A refused connection is an AggregateError with a code but no message.
  const { message, code } = error as NodeJS.ErrnoException;
  const refused = code === "ECONNREFUSED" || message?.includes("ECONNREFUSED");
  console.error(refused ? "Rewind is not running. Start it with: npm run rewind:up" : message);
  process.exitCode = 3;
}

async function up(workers: string): Promise<void> {
  const count = Number(workers);
  if (!Number.isInteger(count) || count < 1 || count > MAX_WORKERS)
    throw new Error(`--workers must be a whole number from 1 to ${MAX_WORKERS}`);
  await buildImage();
  await engine.addSamples();
  await engine.up(count);
  console.log(`Rewind is running with ${count} ${count === 1 ? "worker" : "workers"}`);
  console.log(`Open ${engine.urls.web}`);
}

/** Containers see one directory, so a recording from elsewhere is copied there. */
async function importRecording(path: string): Promise<string> {
  const file = path.startsWith("file:") ? fileURLToPath(path) : resolve(path);
  const directory = resolve(engine.options.recordingsDirectory);
  let name = basename(file);
  if (dirname(file) !== directory) {
    const hash = createHash("sha256").update(await readFile(file)).digest("hex");
    name = `import_${hash.slice(0, 16)}.ndjson.gz`;
    await copyFile(file, join(directory, name));
  }
  return `file:///recordings/${encodeURIComponent(name)}`;
}

async function send(command: Command): Promise<void> {
  const queue = await connectQueue(engine.urls.rabbitmq);
  try {
    await queue.publish(QUEUES.commands, command);
  } finally {
    await queue.close();
  }
}

/** Shows live progress, and the outcome. PostgreSQL decides when it is over. */
async function watch(sessionId: string): Promise<void> {
  const store = await Store.connect(engine.urls.postgres);
  const state = await connectRedis(engine.urls.redis);
  try {
    let fewest = Infinity;
    await state.watchProgress(sessionId, (message) => {
      const progress = message as Progress;
      // A resumed search passes through earlier states again.
      if (progress.type !== "remaining" || progress.messages >= fewest) return;
      fewest = progress.messages;
      console.log(`  ${fewest} messages left`);
    });

    let shown: Status | undefined;
    let session: Session | undefined;
    for (let missing = 0; ; await sleep(500)) {
      session = await store.session(sessionId);
      if (!session && ++missing > 20) throw new Error(`There is no session ${sessionId}`);
      if (!session) continue;
      if (session.status !== shown) console.log((shown = session.status));
      if (isFinal(session.status)) break;
    }
    const replays = await store.replays(sessionId);
    console.log(summarise(session, replays, await store.attempts(sessionId)));
    process.exitCode = session.status === "DONE" ? 0 : 1;
  } finally {
    state.close();
    await store.close();
  }
}
