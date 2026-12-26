import type { State, Violation } from "@rewind/contracts";
import type pg from "pg";

export interface Invariant {
  /** What must always be true, for the user. */
  description: string;
  /** Lists what breaks the invariant right now, always in the same order. */
  violations(db: pg.Client): Promise<Violation[]>;
  /** The values behind one violation, given its key. */
  state(db: pg.Client, key: string): Promise<State>;
}

const skuPrefix = "sku:";

export const invariants: Record<string, Invariant> = {
  "stock-not-negative": {
    description: "Stock never goes below zero",
    async violations(db) {
      const { rows } = await db.query<{ sku: string; on_hand: number }>(
        "SELECT sku, on_hand FROM stock WHERE on_hand < 0 ORDER BY sku",
      );
      return rows.map(({ sku, on_hand }) => ({
        key: `${skuPrefix}${sku}`,
        description: `onHand of ${sku} is ${on_hand}`,
      }));
    },
    async state(db, key) {
      const { rows } = await db.query<{ onHand: number; reserved: number }>(
        `SELECT on_hand AS "onHand", reserved FROM stock WHERE sku = $1`,
        [key.slice(skuPrefix.length)],
      );
      return rows[0] ?? null;
    },
  },
};
