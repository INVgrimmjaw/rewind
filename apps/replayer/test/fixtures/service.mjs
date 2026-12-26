// Stands in for a service in replay mode. The payload's SKU says how to behave.
import { createServer } from "node:http";
import { json } from "node:stream/consumers";

if (process.env.DATABASE_URL === "broken") throw new Error("cannot start");

const server = createServer(async (request, response) => {
  const { payload, seq } = await json(request);
  if (payload.sku === "exit") process.exit(7);
  if (payload.sku === "hang") return;
  if (payload.sku === "throw") return response.writeHead(500).end('{"error":"boom"}');
  const seen = { seq, mode: process.env.REWIND_MODE, kafka: process.env.KAFKA_BROKERS ?? null };
  response.end(JSON.stringify({ published: [seen] }));
});
server.listen(0, "127.0.0.1", () =>
  console.log(`replay ready on port ${server.address().port}`),
);
