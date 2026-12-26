import { parseArgs } from "node:util";
import { defaultEngine } from "@rewind/coordinator";
import { LocalStorage } from "@rewind/recordings";
import { record } from "./record.js";

const { values } = parseArgs({
  options: {
    service: { type: "string", default: "inventory" },
    out: { type: "string", default: ".rewind/recordings" },
  },
});
let databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  // The index belongs to Rewind, so it must outlive the demo shop's database.
  const engine = defaultEngine();
  await engine.upPostgres();
  databaseUrl = engine.urls.postgres;
}
const recording = await record({
  service: values.service,
  // The default matches deploy/compose/compose.yaml.
  brokers: (process.env.KAFKA_BROKERS ?? "localhost:19092").split(","),
  databaseUrl,
  storage: new LocalStorage(values.out),
});
console.log(JSON.stringify(recording, null, 2));
