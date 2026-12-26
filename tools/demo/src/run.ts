import { setTimeout as sleep } from "node:timers/promises";
import { CAPTURE_TOPIC, parseMessage, TOPICS, type Message } from "@rewind/contracts";
import { connectAdmin, connectConsumer, connectProducer } from "@rewind/sdk/kafka";
import {
  createPlan,
  expectedOutcome,
  sendTraffic,
  type Order,
  type PlanOptions,
} from "@rewind/traffic-generator";
import pg from "pg";
import { Stack, type StackOptions } from "./stack.js";

const MIN_TIMEOUT_MS = 90_000;
const TIMEOUT_MS_PER_ORDER = 300;
const WATCHER = "demo-watcher";

export interface RunOptions extends PlanOptions {
  duplicate: boolean;
}

export interface RunResult {
  /** The order whose payment is published twice when the duplicate is on. */
  target: Order;
  rejected: number;
  /** SKUs whose final stock is negative. */
  negative: Record<string, number>;
  /** The stock events of the target SKU, in order. */
  trail: Message[];
  /** Differences from the expected outcome. Empty means the run passed. */
  problems: string[];
}

/** Resets everything, runs one seed through the shop and checks the stock. */
export async function runDemo(
  options: RunOptions,
  stackOptions: StackOptions,
  { keepContainers = false } = {},
): Promise<RunResult> {
  const stack = new Stack(stackOptions);
  try {
    await stack.reset();
    return await runShop(options, {
      brokers: stack.brokers,
      inventoryDatabaseUrl: stack.databaseUrl("inventory"),
      startServices: (duplicate) =>
        stack.startServices(duplicate ? { DUPLICATE_PAYMENT_ORDER_ID: duplicate } : {}),
    });
  } finally {
    stack.stopServices();
    if (!keepContainers) await stack.remove();
  }
}

export interface Shop {
  brokers: string[];
  inventoryDatabaseUrl: string;
  /**
   * Called once the topics exist, with the order whose payment is to be
   * published twice. Rejects if a service stops, and never resolves.
   */
  startServices(duplicate: string | undefined): Promise<never>;
}

/** Runs one seed through an empty shop and checks the stock. */
export async function runShop(options: RunOptions, shop: Shop): Promise<RunResult> {
  const plan = createPlan(options);
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, options.orders * TIMEOUT_MS_PER_ORDER);
  const timeout = new AbortController();
  const closers: (() => unknown)[] = [];
  try {
    const admin = connectAdmin(shop.brokers);
    closers.push(() => admin.close());
    await admin.createTopics([...TOPICS, CAPTURE_TOPIC]);

    const failed = Promise.race([
      shop.startServices(options.duplicate ? plan.duplicate.orderId : undefined),
      sleep(timeoutMs, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(`The shop did not finish within ${timeoutMs / 1000} s`);
      }),
    ]);

    const events: Message[] = [];
    const traffic = async () => {
      const producer = connectProducer("traffic-generator", shop.brokers);
      closers.push(() => producer.close());
      const watcher = await connectConsumer(WATCHER, shop.brokers, ["shop.inventory"]);
      closers.push(() => watcher.close());
      const watching = (async () => {
        for await (const delivery of watcher.deliveries()) {
          events.push(parseMessage(delivery.value));
          await delivery.commit();
        }
      })();
      watching.catch(() => {}); // Surfaces through the race below.

      const work = async () => {
        await sendTraffic(plan, {
          send: (messages) => producer.send(messages),
          restocksApplied: (ids) =>
            until(() => {
              const applied = new Set(
                events.filter((e) => e.type === "stock.added").map((e) => e.causationId),
              );
              return ids.every((id) => applied.has(id));
            }),
        });
        // Each service commits an offset only after publishing what the message
        // led to. So once every group has read everything, nothing is in flight.
        await until(() =>
          admin.isIdle({
            orders: TOPICS,
            payments: ["shop.inventory"],
            inventory: TOPICS,
            [WATCHER]: ["shop.inventory"],
          }),
        );
      };
      await Promise.race([
        work(),
        watching.then(() => {
          throw new Error("The watcher lost its Kafka stream");
        }),
      ]);
    };
    await Promise.race([traffic(), failed]);

    const stock = await readStock(shop.inventoryDatabaseUrl);
    return check(options, plan, stock, events);
  } finally {
    timeout.abort();
    await Promise.allSettled(closers.reverse().map((close) => close()));
  }
}

function check(
  options: RunOptions,
  plan: ReturnType<typeof createPlan>,
  stock: Map<string, number>,
  events: Message[],
): RunResult {
  const expected = expectedOutcome(plan, options);
  const problems: string[] = [];

  for (const [sku, onHand] of expected.onHand)
    if (stock.get(sku) !== onHand)
      problems.push(`${sku}: expected onHand ${onHand}, found ${stock.get(sku)}`);

  // Every stock event carries the level after the change, so this sees a SKU
  // that went negative and recovered, not only the final state.
  const everNegative = new Set<string>();
  for (const { payload } of events)
    if ("onHand" in payload && payload.onHand < 0) everNegative.add(payload.sku);
  const allowed = options.duplicate ? [plan.duplicate.sku] : [];
  if ([...everNegative].join() !== allowed.join())
    problems.push(`SKUs seen negative: [${[...everNegative]}], expected [${allowed}]`);

  const rejected = events.filter((e) => e.type === "stock.rejected").length;
  const committed = events.filter((e) => e.type === "stock.committed").length;
  if (rejected !== expected.rejected.size)
    problems.push(`${rejected} orders rejected, expected ${expected.rejected.size}`);
  const payments = plan.orders.length - expected.rejected.size + (options.duplicate ? 1 : 0);
  if (committed !== payments)
    problems.push(`${committed} payments applied, expected ${payments}`);

  return {
    target: plan.duplicate,
    rejected,
    negative: Object.fromEntries([...stock].filter(([, onHand]) => onHand < 0)),
    trail: events.filter((e) => e.payload.sku === plan.duplicate.sku),
    problems,
  };
}

async function readStock(connectionString: string): Promise<Map<string, number>> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query<{ sku: string; on_hand: number }>(
      "SELECT sku, on_hand FROM stock",
    );
    return new Map(rows.map((row) => [row.sku, row.on_hand]));
  } finally {
    await client.end();
  }
}

/** Polls until true. The caller's overall timeout limits the wait. */
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) await sleep(100, undefined, { ref: false });
}
