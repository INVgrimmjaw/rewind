import { createService, type Db } from "@rewind/sdk";

const service = createService({
  name: "inventory",
  // on_hand has no CHECK constraint: one would hide the planted bug.
  schema: `
    CREATE TABLE IF NOT EXISTS stock (
      sku      text PRIMARY KEY,
      on_hand  integer NOT NULL DEFAULT 0,
      reserved integer NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS restocks (
      message_id text PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS reservations (
      order_id text PRIMARY KEY,
      sku      text NOT NULL,
      qty      integer NOT NULL,
      status   text NOT NULL CHECK (status IN ('reserved', 'rejected', 'committed'))
    )`,
});

service.on("inventory.restocked", async ({ messageId, payload }, ctx) => {
  const { sku, qty } = payload;
  const { rowCount } = await ctx.db.query(
    "INSERT INTO restocks (message_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [messageId],
  );
  if (rowCount) {
    await ctx.db.query(
      `INSERT INTO stock (sku, on_hand) VALUES ($1, $2)
       ON CONFLICT (sku) DO UPDATE SET on_hand = stock.on_hand + $2`,
      [sku, qty],
    );
  }
  await ctx.publish("stock.added", { id: ctx.id(), sku, qty, ...(await levels(ctx.db, sku)) });
});

service.on("order.placed", async ({ payload }, ctx) => {
  const { orderId, sku, qty } = payload;
  let status = await reservationStatus(ctx.db, orderId);
  if (!status) {
    const { rowCount } = await ctx.db.query(
      `UPDATE stock SET reserved = reserved + $2
       WHERE sku = $1 AND on_hand - reserved >= $2`,
      [sku, qty],
    );
    status = rowCount ? "reserved" : "rejected";
    await ctx.db.query(
      "INSERT INTO reservations (order_id, sku, qty, status) VALUES ($1, $2, $3, $4)",
      [orderId, sku, qty, status],
    );
  }

  const now = await levels(ctx.db, sku);
  if (status === "rejected") {
    await ctx.publish("stock.rejected", { id: ctx.id(), orderId, sku, qty, ...now });
  } else {
    await ctx.publish("stock.reserved", { id: ctx.id(), ...payload, ...now });
  }
});

service.on("payment.completed", async ({ payload }, ctx) => {
  const { orderId } = payload;
  const { rows } = await ctx.db.query<{ sku: string; qty: number }>(
    "SELECT sku, qty FROM reservations WHERE order_id = $1 AND status <> 'rejected'",
    [orderId],
  );
  const reservation = rows[0];
  if (!reservation) return;
  const { sku, qty } = reservation;

  // PLANTED BUG, do not fix: this never checks whether the reservation is
  // already 'committed', so a redelivered payment takes the stock twice.
  // Rewind exists to find this. See "The demo shop" in README.md.
  await ctx.db.query(
    "UPDATE stock SET on_hand = on_hand - $2, reserved = reserved - $2 WHERE sku = $1",
    [sku, qty],
  );
  await ctx.db.query("UPDATE reservations SET status = 'committed' WHERE order_id = $1", [
    orderId,
  ]);
  await ctx.publish("stock.committed", {
    id: ctx.id(),
    orderId,
    sku,
    qty,
    ...(await levels(ctx.db, sku)),
  });
});

async function reservationStatus(db: Db, orderId: string): Promise<string | undefined> {
  const { rows } = await db.query<{ status: string }>(
    "SELECT status FROM reservations WHERE order_id = $1",
    [orderId],
  );
  return rows[0]?.status;
}

async function levels(db: Db, sku: string): Promise<{ onHand: number; reserved: number }> {
  const { rows } = await db.query<{ onHand: number; reserved: number }>(
    'SELECT on_hand AS "onHand", reserved FROM stock WHERE sku = $1',
    [sku],
  );
  return rows[0] ?? { onHand: 0, reserved: 0 };
}

await service.start();
