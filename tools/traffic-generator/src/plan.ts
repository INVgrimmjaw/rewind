export interface Restock {
  messageId: string;
  sku: string;
  qty: number;
}

export interface Order {
  messageId: string;
  orderId: string;
  sku: string;
  qty: number;
  amount: number;
}

export interface Plan {
  restocks: Restock[];
  orders: Order[];
  /**
   * The order whose payment is published twice. It buys the only unit of its
   * SKU, so the duplicate always takes that SKU to -1.
   */
  duplicate: Order;
}

export interface PlanOptions {
  seed: number;
  orders: number;
}

/** Builds the whole run from the seed. The same options give the same plan. */
export function createPlan({ seed, orders: count }: PlanOptions): Plan {
  if (!Number.isInteger(count) || count < 1) throw new Error("orders must be at least 1");
  const random = seededRandom(seed);
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));

  // A few SKUs have a single unit and a single buyer. The rest share the
  // remaining orders, and some of those run out of stock.
  const singles = Math.ceil(count / 20);
  const shared = Math.ceil((count - singles) / 8);
  const skus = shuffle(
    Array.from({ length: singles + shared }, (_, i) => `SKU-${pad(i + 1)}`),
    random,
  );
  const singleSkus = skus.slice(0, singles);
  const sharedSkus = skus.slice(singles);

  const lines = shuffle(
    [
      ...singleSkus.map((sku) => ({ sku, qty: 1 })),
      ...Array.from({ length: count - singles }, () => ({
        sku: sharedSkus[int(0, sharedSkus.length - 1)]!,
        qty: int(1, 3),
      })),
    ],
    random,
  );
  const orders = lines.map((line, i) => ({
    messageId: `request-${pad(i + 1)}`,
    orderId: `order-${pad(i + 1)}`,
    ...line,
    amount: line.qty * int(100, 9_999),
  }));

  const quantities = [
    ...singleSkus.map((sku) => ({ sku, qty: 1 })),
    ...sharedSkus.flatMap((sku) => {
      const demand = lines.reduce((sum, l) => sum + (l.sku === sku ? l.qty : 0), 0);
      const supply = Math.max(2, Math.round((demand * int(70, 130)) / 100));
      const first = int(1, supply - 1);
      return [
        { sku, qty: first },
        { sku, qty: supply - first },
      ];
    }),
  ];
  const restocks = shuffle(quantities, random).map((restock, i) => ({
    messageId: `restock-${pad(i + 1)}`,
    ...restock,
  }));

  const candidates = orders.filter((order) => singleSkus.includes(order.sku));
  return { restocks, orders, duplicate: candidates[int(0, candidates.length - 1)]! };
}

export interface Outcome {
  /** `onHand` for each SKU once every order is settled. */
  onHand: Map<string, number>;
  rejected: Set<string>;
}

/** Works out what the shop should end up with, without running it. */
export function expectedOutcome(plan: Plan, { duplicate }: { duplicate: boolean }): Outcome {
  const onHand = new Map<string, number>();
  const add = (sku: string, qty: number) => onHand.set(sku, (onHand.get(sku) ?? 0) + qty);
  for (const { sku, qty } of plan.restocks) add(sku, qty);

  const rejected = new Set<string>();
  for (const { orderId, sku, qty } of plan.orders) {
    if ((onHand.get(sku) ?? 0) >= qty) add(sku, -qty);
    else rejected.add(orderId);
  }
  if (duplicate) add(plan.duplicate.sku, -plan.duplicate.qty);
  return { onHand, rejected };
}

const pad = (n: number) => String(n).padStart(4, "0");

/** mulberry32: small, fast and the same on every machine. Not for security. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}
