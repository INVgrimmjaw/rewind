import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));

export const SERVICES = ["orders", "payments", "inventory"] as const;

export interface StackOptions {
  /** Compose project name. Each project has its own containers and data. */
  project: string;
  kafkaPort: number;
  postgresPort: number;
  /** Another Compose file, whose settings win. */
  override?: string;
}

/** The containers of one run, and the service processes that use them. */
export class Stack {
  readonly brokers: string[];
  readonly #options: StackOptions;
  readonly #children: ChildProcess[] = [];

  constructor(options: StackOptions) {
    this.#options = options;
    this.brokers = [`localhost:${options.kafkaPort}`];
  }

  databaseUrl(role: string, database = "shop"): string {
    return `postgres://${role}:rewind-local@localhost:${this.#options.postgresPort}/${database}`;
  }

  /** Deletes this project's containers and data, then starts empty ones. */
  async reset(): Promise<void> {
    await this.remove();
    try {
      await this.#compose("up", "--detach", "--wait");
    } catch (error) {
      // The error only says that a container stopped, not why.
      const logs = await this.#compose("logs", "--no-color", "--tail", "60", "kafka", "postgres");
      throw new Error(`The containers did not start: ${error}\n${logs}`);
    }
    const id = (await this.#compose("ps", "--quiet", "kafka")).trim();
    const { stdout } = await run("docker", ["inspect", "--format", "{{.RestartCount}}", id]);
    if (Number(stdout) > 0)
      console.log(`Kafka crashed as it started, and Docker started it again (${stdout.trim()} times)`);
  }

  async remove(): Promise<void> {
    await this.#compose("down", "--volumes", "--remove-orphans", "--timeout", "1");
  }

  /** Starts one process per service. The promise rejects if any of them exits. */
  startServices(extraEnv: Record<string, string>): Promise<never> {
    return new Promise((_, reject) => {
      for (const name of SERVICES) {
        const child = spawn(process.execPath, [`services/${name}/dist/index.js`], {
          cwd: root,
          env: {
            ...process.env,
            ...extraEnv,
            KAFKA_BROKERS: this.brokers.join(","),
            DATABASE_URL: this.databaseUrl(name),
          },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (code) =>
          reject(new Error(`${name} stopped with code ${code}\n${stderr}`)),
        );
        this.#children.push(child);
      }
    });
  }

  stopServices(): void {
    for (const child of this.#children.splice(0)) child.kill();
  }

  async #compose(...args: string[]): Promise<string> {
    const { project, kafkaPort, postgresPort, override } = this.#options;
    const files = ["deploy/compose/compose.yaml", ...(override ? [override] : [])];
    const { stdout } = await run(
      "docker",
      ["compose", "-p", project, ...files.flatMap((file) => ["-f", file]), ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          KAFKA_PORT: String(kafkaPort),
          POSTGRES_PORT: String(postgresPort),
        },
      },
    );
    return stdout;
  }
}

/** Ports that are free right now, held together so that they differ. */
export async function findFreePorts(count: number): Promise<number[]> {
  const open = () =>
    new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
      const server = createServer().once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  const servers = await Promise.all(Array.from({ length: count }, open));
  const ports = servers.map((s) => (s.address() as AddressInfo).port);
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  return ports;
}

export async function freePorts(): Promise<{ kafkaPort: number; postgresPort: number }> {
  const [kafkaPort, postgresPort] = await findFreePorts(2);
  return { kafkaPort: kafkaPort!, postgresPort: postgresPort! };
}
