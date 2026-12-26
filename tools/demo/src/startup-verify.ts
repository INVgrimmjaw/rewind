import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ReplayDatabase } from "@rewind/replayer";
import pg from "pg";
import { findFreePorts, Stack } from "./stack.js";

// Two things that go wrong only sometimes, while everything starts. Both made
// other checks fail about one time in five, so this makes them happen often.

const WORKERS = 4;
const ROUNDS = 2000;
const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout;
const failures: string[] = [];

await databases();
await kafka();
console.log(failures.length === 0 ? "\nPASS" : `\nFAIL: ${failures.join("; ")}`);
process.exitCode = failures.length === 0 ? 0 : 1;

/** Workers claim databases at the same moment. None may disturb another. */
async function databases(): Promise<void> {
  const [port] = await findFreePorts(1);
  const init = fileURLToPath(
    new URL("../../../deploy/compose/replay-postgres-init.sql", import.meta.url),
  );
  const urls = Array.from(
    { length: 8 },
    (_, i) => `postgres://replay:rewind-local@localhost:${port}/replay_${i + 1}`,
  );
  const container = (
    await docker(
      ...["run", "--detach", "--rm", "--publish", `127.0.0.1:${port}:5432`],
      ...["--env", "POSTGRES_PASSWORD=rewind-local"],
      ...["--volume", `${init}:/docker-entrypoint-initdb.d/init.sql:ro`, "postgres:18-alpine"],
    )
  ).trim();
  try {
    await untilConnected(urls.at(-1)!);
    const errors = new Map<string, number>();
    const inUse = new Set<string>();
    let shared = 0;
    await Promise.all(
      Array.from({ length: WORKERS }, async () => {
        for (let round = 0; round < ROUNDS; round++) {
          let database: ReplayDatabase | undefined;
          try {
            database = await ReplayDatabase.claim(urls);
            if (inUse.has(database.url)) shared++;
            inUse.add(database.url);
            await database.reset();
          } catch (error) {
            errors.set(String(error), (errors.get(String(error)) ?? 0) + 1);
          }
          if (database) {
            inUse.delete(database.url);
            await database.release();
          }
        }
      }),
    );
    check(
      `${WORKERS} workers claimed and emptied a database ${ROUNDS} times each`,
      errors.size === 0,
      [...errors].map(([error, times]) => `${times} times ${error}`).join(", "),
    );
    check("no two workers had the same database", shared === 0);

    // What emptying a database must still do: end a service that was left behind.
    const database = await ReplayDatabase.claim(urls);
    const leftover = new pg.Client({ connectionString: database.url });
    let ended = false;
    leftover.on("error", () => (ended = true));
    await leftover.connect();
    await leftover.query("CREATE TABLE left_behind (id int); BEGIN; SELECT * FROM left_behind");
    await database.reset();
    await sleep(500);
    const { rows } = await database.client.query("SELECT to_regclass('left_behind') AS name");
    check("a service that was left behind is disconnected", ended);
    check("its table is gone", rows[0].name === null);
    await database.release();
  } finally {
    await docker("rm", "--force", container);
  }
}

/** Kafka's native image sometimes crashes as it starts. The demo shop must still start. */
async function kafka(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "rewind-"));
  const override = join(directory, "crash.yaml");
  // Fails the first time that the container starts, and is the real thing after that.
  await writeFile(
    override,
    `services:
  kafka:
    command: ["sh", "-c", "[ -e /tmp/crashed ] || { touch /tmp/crashed; exit 1; }; exec /etc/kafka/docker/run"]
`,
  );
  const [kafkaPort, postgresPort] = await findFreePorts(2);
  const stack = new Stack({
    project: "rewind-verify-startup",
    kafkaPort: kafkaPort!,
    postgresPort: postgresPort!,
    override,
  });
  try {
    const error = await stack.reset().then(
      () => undefined,
      (error: unknown) => String(error),
    );
    check("the demo shop starts although Kafka crashed once", error === undefined, error);
  } finally {
    await stack.remove();
    await rm(directory, { recursive: true });
  }
}

async function untilConnected(connectionString: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    const client = new pg.Client({ connectionString });
    client.on("error", () => {});
    try {
      await client.connect();
      return await client.end();
    } catch (error) {
      if (tries === 60) throw error;
      await sleep(1000);
    }
  }
}

function check(what: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail && `: ${detail}`}`);
  if (!ok) failures.push(what);
}
