import type pg from "pg";

/** Describes the violation, or returns undefined if the invariant holds. */
export type Invariant = (db: pg.Client) => Promise<string | undefined>;

export const invariants: Record<string, Invariant> = {
  "stock-not-negative": async (db) => {
    const { rows } = await db.query<{ sku: string; on_hand: number }>(
      "SELECT sku, on_hand FROM stock WHERE on_hand < 0 ORDER BY sku",
    );
    if (rows.length === 0) return undefined;
    return rows.map(({ sku, on_hand }) => `onHand of ${sku} is ${on_hand}`).join(", ");
  },
};
