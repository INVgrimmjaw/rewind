import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { parse } from "yaml";

export interface Running {
  container: StartedTestContainer;
  /** On this computer. */
  port: number;
}

interface Service {
  image: string;
  environment?: Record<string, string | number>;
  command?: string[];
}

/** One service of a Compose file, so that these tests use the images and settings that Rewind does. */
function describe(file: string, name: string): Service {
  const path = fileURLToPath(new URL(`../../../deploy/compose/${file}`, import.meta.url));
  const service = parse(readFileSync(path, "utf8"), { merge: true }).services[name] as Service;
  return {
    ...service,
    // Compose turns "$$" into "$".
    ...(service.command && { command: service.command.map((part) => part.replaceAll("$$", "$")) }),
  };
}

async function start(
  { image, environment = {}, command }: Service,
  port: number,
  { host, ready, times = 1 }: { host?: number; ready?: RegExp; times?: number } = {},
): Promise<Running> {
  const variables = Object.entries(environment).map(([key, value]) => [key, String(value)]);
  let container = new GenericContainer(image)
    .withEnvironment(Object.fromEntries(variables))
    .withExposedPorts(host ? { container: port, host } : port)
    .withWaitStrategy(ready ? Wait.forLogMessage(ready, times) : Wait.forListeningPorts())
    .withStartupTimeout(120_000);
  if (command) container = container.withCommand(command);
  const started = await container.start();
  return { container: started, port: started.getMappedPort(port) };
}

export const startRabbitmq = () =>
  start(describe("rewind.yaml", "rabbitmq"), 5672, { ready: /Server startup complete/ });

export const startRedis = () => start(describe("rewind.yaml", "redis"), 6379);

export const startPostgres = () => {
  const service = describe("rewind.yaml", "postgres");
  // The image starts a server for its setup first, so the second message counts.
  return start(service, 5432, { ready: /ready to accept connections/, times: 2 });
};

export async function startKafka(): Promise<Running> {
  // Kafka tells clients its own address, so the port must be known before it starts.
  const host = await freePort();
  const service = describe("compose.yaml", "kafka");
  service.environment!.KAFKA_ADVERTISED_LISTENERS = `HOST://localhost:${host}`;
  return start(service, 9092, { host, ready: /Kafka Server started/ });
}

/** Another implementation of Cloud Storage's API than the one in packages/recordings. */
export const startStorage = () =>
  start(
    {
      image: "fsouza/fake-gcs-server:1.56.1",
      command: ["-scheme", "http", "-port", "4443", "-backend", "memory"],
    },
    4443,
  );

export const urls = {
  rabbitmq: ({ port }: Running) => `amqp://rewind:rewind-local@localhost:${port}`,
  redis: ({ port }: Running) => `redis://localhost:${port}`,
  postgres: ({ port }: Running) => `postgres://rewind:rewind-local@localhost:${port}/rewind`,
  storage: ({ port }: Running) => `http://localhost:${port}`,
};

export async function createBucket(storage: Running, name: string): Promise<void> {
  const response = await fetch(`${urls.storage(storage)}/storage/v1/b?project=test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw new Error(`Could not create ${name}: ${response.status}`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
