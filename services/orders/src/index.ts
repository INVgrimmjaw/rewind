import { createService } from "@rewind/sdk";

const service = createService({
  name: "orders",
  schema: `
    CREATE TABLE IF NOT EXISTS orders (
      order_id  text PRIMARY KEY,
      sku       text NOT NULL,
      qty       integer NOT NULL,
      amount    integer NOT NULL,
      status    text NOT NULL DEFAULT 'placed',
      placed_at timestamptz NOT NULL
    )`,
});

service.on("order.requested", async ({ payload }, ctx) => {
  await ctx.db.query(
    `INSERT INTO orders (order_id, sku, qty, amount, placed_at)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [payload.orderId, payload.sku, payload.qty, payload.amount, ctx.now()],
  );
  await ctx.publish("order.placed", { id: ctx.id(), ...payload });
});

service.on("stock.rejected", async ({ payload }, ctx) => {
  await ctx.db.query("UPDATE orders SET status = 'rejected' WHERE order_id = $1", [
    payload.orderId,
  ]);
});

service.on("payment.completed", async ({ payload }, ctx) => {
  await ctx.db.query("UPDATE orders SET status = 'paid' WHERE order_id = $1", [
    payload.orderId,
  ]);
});

await service.start();
