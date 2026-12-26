import { createService } from "@rewind/sdk";

/** Demo only: the payment for this order is published twice. */
const duplicateOrderId = process.env.DUPLICATE_PAYMENT_ORDER_ID;

const service = createService({
  name: "payments",
  schema: `
    CREATE TABLE IF NOT EXISTS payments (
      order_id   text PRIMARY KEY,
      message_id text NOT NULL,
      amount     integer NOT NULL,
      charged_at timestamptz NOT NULL
    )`,
});

// Charging on order.placed instead would race inventory: Kafka does not order
// messages across topics, so the payment could arrive before the reservation.
service.on("stock.reserved", async ({ payload }, ctx) => {
  const { orderId, sku, amount } = payload;
  await ctx.db.query(
    `INSERT INTO payments (order_id, message_id, amount, charged_at)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [orderId, ctx.id(), amount, ctx.now()],
  );
  // On a redelivery this finds the first charge, so the messageId is reused.
  const { rows } = await ctx.db.query<{ message_id: string }>(
    "SELECT message_id FROM payments WHERE order_id = $1",
    [orderId],
  );
  const event = { id: rows[0]!.message_id, orderId, sku, amount };

  await ctx.publish("payment.completed", event);
  if (orderId === duplicateOrderId) await ctx.publish("payment.completed", event);
});

await service.start();
