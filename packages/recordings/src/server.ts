import { createServer, type Server } from "node:http";
import { pipeline } from "node:stream/promises";
import type { RecordingSource } from "./index.js";

/**
 * Offers files as one bucket, through the two calls of Cloud Storage's JSON API
 * that `ObjectStorage` uses: list the objects, and read one. There is nothing
 * here that could write.
 */
export function serveRecordings(storage: RecordingSource, bucket: string): Server {
  return createServer(async (request, response) => {
    const answer = (status: number, body: object) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.method !== "GET") return answer(405, { error: "This server is read-only" });
      const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
      if (pathname === "/healthz") return answer(200, { status: "ok" });
      const [, wanted, name] = /^\/storage\/v1\/b\/([^/]+)\/o(?:\/([^/]+))?$/.exec(pathname) ?? [];
      if (wanted !== bucket) return answer(404, { error: "Not found" });
      // Only names on this list are opened, so a request cannot name another file.
      const files = await storage.list();
      if (!name)
        return answer(200, {
          kind: "storage#objects",
          items: files.map(({ name, version }) => ({ name, bucket, generation: version })),
        });
      const file = files.find((file) => file.name === decodeURIComponent(name));
      if (!file || searchParams.get("alt") !== "media") return answer(404, { error: "Not found" });
      response.writeHead(200, { "content-type": "application/octet-stream" });
      await pipeline(storage.read(file.uri), response);
    } catch (error) {
      console.error(`${request.method} ${request.url}: ${error}`);
      // After the headers, only a broken connection tells the reader.
      if (response.headersSent) response.destroy();
      else answer(error instanceof URIError ? 400 : 500, { error: "Could not answer" });
    }
  });
}
