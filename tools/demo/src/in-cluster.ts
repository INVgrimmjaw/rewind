import { record } from "@rewind/recorder";
import { storageFrom } from "@rewind/recordings";
import pg from "pg";
import { runShop } from "./run.js";

// Runs orders through the demo shop in a cluster, then records what the
// inventory service received. The web app lists the recording afterwards.
const inventoryDatabaseUrl = env("INVENTORY_DATABASE_URL");
if (await hasStock()) {
  console.log("The shop has had its orders, probably from an earlier version. Nothing to do.");
  process.exit(0);
}
const brokers = env("KAFKA_BROKERS").split(",");
const { target, problems } = await runShop(
  { seed: Number(env("SEED")), orders: Number(env("ORDERS")), duplicate: true },
  {
    brokers,
    inventoryDatabaseUrl,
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
  storage: storageFrom(process.env),
});
console.log(`Recorded ${messageCount} messages as ${id}. The stock of ${target.sku} went negative.`);
process.exit(0);

async function hasStock(): Promise<boolean> {
  const client = new pg.Client({ connectionString: inventoryDatabaseUrl });
  await client.connect();
  try {
    // The inventory service creates the table when it starts.
    const { rows } = await client.query("SELECT to_regclass('stock') IS NOT NULL AS found");
    if (!rows[0].found) return false;
    return (await client.query("SELECT 1 FROM stock LIMIT 1")).rowCount === 1;
  } finally {
    await client.end();
  }
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable`);
  return value;
}
