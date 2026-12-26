import { parseArgs } from "node:util";
import { runDemo } from "./run.js";

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "42" },
    orders: { type: "string", default: "100" },
    "no-duplicate": { type: "boolean", default: false },
  },
});
const options = {
  seed: wholeNumber("seed", values.seed),
  orders: wholeNumber("orders", values.orders),
  duplicate: !values["no-duplicate"],
};

console.log(
  `Resetting, then running seed ${options.seed} with ${options.orders} orders, duplicate payment ${options.duplicate ? "on" : "off"}...`,
);
const { target, rejected, negative, trail, problems } = await runDemo(
  options,
  {
    project: "rewind",
    kafkaPort: Number(process.env.KAFKA_PORT ?? 19092),
    postgresPort: Number(process.env.POSTGRES_PORT ?? 15432),
  },
  { keepContainers: true },
);

console.log(`\nStock events for ${target.sku} (${target.orderId}):`);
console.table(
  trail.map(({ type, payload }) => ({
    event: type,
    onHand: "onHand" in payload ? payload.onHand : "",
    reserved: "reserved" in payload ? payload.reserved : "",
  })),
);
console.log(`Orders rejected for lack of stock: ${rejected}`);
console.log(
  `Negative stock: ${Object.entries(negative).map(([sku, n]) => `${sku} = ${n}`).join(", ") || "none"}`,
);
for (const problem of problems) console.error(`PROBLEM: ${problem}`);
console.log(problems.length === 0 ? "\nPASS: as expected" : "\nFAIL");
console.log("Kafka and PostgreSQL are still running. Remove them with: npm run demo:down");
process.exitCode = problems.length === 0 ? 0 : 1;

function wholeNumber(name: string, text: string): number {
  if (!/^\d+$/.test(text)) throw new Error(`--${name} must be a whole number`);
  return Number(text);
}
