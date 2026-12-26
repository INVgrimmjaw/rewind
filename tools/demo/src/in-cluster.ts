import { record } from "@rewind/recorder";
import { LocalStorage } from "@rewind/recordings";
import { runShop } from "./run.js";

// Runs orders through the demo shop in a cluster, then records what the
// inventory service received. The web app lists the recording afterwards.
const brokers = env("KAFKA_BROKERS").split(",");
const { target, problems } = await runShop(
  { seed: Number(env("SEED")), orders: Number(env("ORDERS")), duplicate: true },
  {
    brokers,
    inventoryDatabaseUrl: env("INVENTORY_DATABASE_URL"),
    startServices: (duplicate) => {
      // The payments service is already running, and was told this order.
      const expected = env("DUPLICATE_PAYMENT_ORDER_ID");
      if (duplicate !== expected)
        throw new Error(`Set demo.duplicatePaymentOrderId to ${duplicate}, not ${expected}`);
      return new Promise(() => {});
    },
  },
);
if (problems.length > 0) throw new Error(problems.join("; "));
const { id, messageCount } = await record({
  service: "inventory",
  brokers,
  databaseUrl: env("DATABASE_URL"),
  storage: new LocalStorage(env("RECORDINGS_DIRECTORY")),
});
console.log(`Recorded ${messageCount} messages as ${id}. The stock of ${target.sku} went negative.`);
process.exit(0);

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
