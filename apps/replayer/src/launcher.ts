import { createServer, type Server } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { entryOf, startProcess, type RunningService } from "./service-process.js";

/** How long to wait for a launcher that is itself being restarted. */
const CONNECT_ATTEMPTS = 40;
const CONNECT_DELAY_MS = 500;

/**
 * Starts and stops services for a replayer in another container, so that the
 * service under test cannot see the replayer's credentials. A new process is
 * started for every candidate, as without a launcher. Only one runs at a time.
 */
export function createLauncher(entry: (service: string) => string = entryOf): Server {
  let running: RunningService | undefined;
  let last: Promise<unknown> = Promise.resolve();

  const calls: Record<string, (body: Record<string, unknown>) => Promise<object>> = {
    "/start": async ({ service, databaseUrl }) => {
      if (typeof service !== "string" || !/^[a-z][a-z0-9-]*$/.test(service))
        throw new Error("Not the name of a service");
      if (typeof databaseUrl !== "string") throw new Error("The service needs a database");
      await running?.stop(); // Its replayer went away without stopping it.
      running = undefined;
      running = await startProcess(entry(service), databaseUrl);
      return { port: running.port };
    },
    "/killed-by": async () => {
      // Then this launcher was restarted, and does not know what happened.
      if (!running) throw new Error("No service was started");
      return { signal: (await running.killedBy()) ?? null };
    },
    "/stop": async () => {
      await running?.stop();
      running = undefined;
      return {};
    },
  };

  return createServer(async (request, response) => {
    const answer = (status: number, body: object) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.method === "GET" && request.url === "/healthz") return answer(200, {});
    const call = Object.hasOwn(calls, request.url ?? "") ? calls[request.url!] : undefined;
    if (request.method !== "POST" || !call) return answer(404, { error: "Not found" });
    // One call at a time, in the order they came.
    const done = last.then(async () => call((await json(request)) as Record<string, unknown>));
    last = done.catch(() => {});
    done.then(
      (body) => answer(200, body),
      (error: Error) => answer(500, { error: error.message }),
    );
  });
}

/** Starts a service through the launcher at `url`. */
export async function startRemote(
  url: string,
  service: string,
  databaseUrl: string,
): Promise<RunningService> {
  const { port } = await call(url, "/start", { service, databaseUrl }, CONNECT_ATTEMPTS);
  return {
    port: port as number,
    // If the launcher is gone, its container was restarted, and this throws.
    // That too says nothing about the deliveries.
    killedBy: async () => ((await call(url, "/killed-by")).signal as string | null) ?? undefined,
    stop: async () => void (await call(url, "/stop")),
  };
}

async function call(
  url: string,
  path: string,
  body: object = {},
  attempts = 1,
): Promise<Record<string, unknown>> {
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(new URL(path, url), {
        method: "POST",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (attempt >= attempts)
        throw new Error("The service's launcher does not answer", { cause: error });
      await sleep(CONNECT_DELAY_MS);
      continue;
    }
    const answer = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new Error(`${answer.error}`);
    return answer;
  }
}
