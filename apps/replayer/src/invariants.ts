import type { Violation } from "@rewind/contracts";
import type pg from "pg";

/** Lists what breaks the invariant right now, always in the same order. */
export type Invariant = (db: pg.Client) => Promise<Violation[]>;

export const invariants: Record<string, Invariant> = {
  "stock-not-negative": async (db) => {
    const { rows } = await db.query<{ sku: string; on_hand: number }>(
      "SELECT sku, on_hand FROM stock WHERE on_hand < 0 ORDER BY sku",
    );
    return rows.map(({ sku, on_hand }) => ({
      key: `sku:${sku}`,
      description: `onHand of ${sku} is ${on_hand}`,
    }));
  },
};
