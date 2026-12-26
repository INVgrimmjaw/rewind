import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));

export interface EngineOptions {
  /** Compose project name. Each project has its own containers and data. */
  project: string;
  rabbitmqPort: number;
  redisPort: number;
  postgresPort: number;
  /** Where the web app is opened. */
  webPort: number;
  /** Mounted read-only at /recordings. */
  recordingsDirectory: string;
}

/** The defaults of deploy/compose/rewind.yaml, unless the environment differs. */
export function defaultEngine(): Engine {
  return new Engine({
    project: "rewind-engine",
    rabbitmqPort: Number(process.env.REWIND_RABBITMQ_PORT ?? 15674),
    redisPort: Number(process.env.REWIND_REDIS_PORT ?? 16379),
    postgresPort: Number(process.env.REWIND_POSTGRES_PORT ?? 15433),
    webPort: Number(process.env.REWIND_PORT ?? 8080),
    recordingsDirectory: `${root}.rewind/recordings`,
  });
}

/** Rewind's containers, as described in deploy/compose/rewind.yaml. */
export class Engine {
  readonly options: EngineOptions;

  constructor(options: EngineOptions) {
    this.options = options;
  }

  get urls() {
    const { rabbitmqPort, redisPort, postgresPort, webPort } = this.options;
    return {
      rabbitmq: `amqp://rewind:rewind-local@localhost:${rabbitmqPort}`,
      redis: `redis://localhost:${redisPort}`,
      postgres: `postgres://rewind:rewind-local@localhost:${postgresPort}/rewind`,
      web: `http://localhost:${webPort}`,
    };
  }

  /** Starts what is not running. Containers with an old image are replaced. */
  async up(workers: number, workerEntry?: string): Promise<void> {
    await this.#ensureDirectory();
    await this.compose(
      ["up", "--detach", "--wait", "--scale", `worker=${workers}`],
      workerEntry ? { REWIND_WORKER: workerEntry } : {},
    );
  }

  /** Starts only the database that holds the recording index. */
  async upPostgres(): Promise<void> {
    await this.#ensureDirectory();
    await this.compose(["up", "--detach", "--wait", "postgres"]);
  }

  /** Removes the containers. Sessions and recordings stay, unless asked. */
  async down({ volumes = false } = {}): Promise<void> {
    await this.compose(["down", "--timeout", "2", ...(volumes ? ["--volumes"] : [])]);
  }

  async compose(args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
    const { project, rabbitmqPort, redisPort, postgresPort, webPort, recordingsDirectory } =
      this.options;
    const { stdout } = await run(
      "docker",
      ["compose", "-p", project, "-f", "deploy/compose/rewind.yaml", ...args],
      {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          REWIND_RABBITMQ_PORT: String(rabbitmqPort),
          REWIND_REDIS_PORT: String(redisPort),
          REWIND_POSTGRES_PORT: String(postgresPort),
          REWIND_PORT: String(webPort),
          REWIND_RECORDINGS_DIR: recordingsDirectory,
          ...env,
        },
      },
    );
    return stdout;
  }

  /** Puts the example recordings where the web app lists them. */
  async addSamples(): Promise<void> {
    await this.#ensureDirectory();
    const fixtures = `${root}fixtures/recordings/`;
    const names = (await readdir(fixtures)).filter((name) => name.endsWith(".ndjson.gz"));
    await Promise.all(
      names.map((name) =>
        copyFile(fixtures + name, `${this.options.recordingsDirectory}/sample-${name}`),
      ),
    );
  }

  /** Docker would create a missing one as root. */
  async #ensureDirectory(): Promise<void> {
    await mkdir(this.options.recordingsDirectory, { recursive: true });
  }
}
