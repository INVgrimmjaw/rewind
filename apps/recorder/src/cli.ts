import { parseArgs } from "node:util";
import { LocalStorage } from "@rewind/recordings";
import { record } from "./record.js";

// The defaults match deploy/compose/compose.yaml.
const { values } = parseArgs({
  options: {
    service: { type: "string", default: "inventory" },
    out: { type: "string", default: ".rewind/recordings" },
  },
});
const recording = await record({
  service: values.service,
  brokers: (process.env.KAFKA_BROKERS ?? "localhost:19092").split(","),
  databaseUrl:
    process.env.DATABASE_URL ?? "postgres://rewind:rewind-local@localhost:15432/shop",
  storage: new LocalStorage(values.out),
});
console.log(JSON.stringify(recording, null, 2));
