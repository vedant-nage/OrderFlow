import type { PoolClient } from 'pg';
import { pool } from './database';

export function paymentStatusForTerminalStatus(
  terminalStatus: 'FAILED' | 'EXPIRED',
): 'FAILED' | 'CANCELLED' {
  return terminalStatus === 'EXPIRED' ? 'CANCELLED' : 'FAILED';
}

export async function releasePendingOrder(
  client: PoolClient,
  tenantId: string,
  orderId: string,
  terminalStatus: 'FAILED' | 'EXPIRED',
): Promise<boolean> {
  const orderResult = await client.query<{ status: string }>(
    `SELECT status FROM orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [tenantId, orderId],
  );
  const order = orderResult.rows[0];
  if (!order || order.status !== 'PENDING') {
    return false;
  }

  const updated = await client.query(
    `UPDATE orders SET status = $3::order_status, updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2 AND status = 'PENDING'`,
    [tenantId, orderId, terminalStatus],
  );
  if (updated.rowCount !== 1) {
    return false;
  }

  await client.query(
    `UPDATE products product
     SET stock = product.stock + item.quantity,
         version = product.version + 1,
         updated_at = NOW()
     FROM order_items item
     WHERE item.tenant_id = $1 AND item.order_id = $2
       AND product.tenant_id = item.tenant_id AND product.id = item.product_id`,
    [tenantId, orderId],
  );
  await client.query(
    `UPDATE payments
     SET status = $3::payment_status,
         updated_at = NOW()
     WHERE tenant_id = $1 AND order_id = $2 AND status IN ('CREATED', 'PENDING')`,
    [tenantId, orderId, paymentStatusForTerminalStatus(terminalStatus)],
  );

  const eventType = terminalStatus === 'EXPIRED' ? 'ORDER_EXPIRED' : 'ORDER_FAILED';
  await client.query(
    `INSERT INTO outbox_events
       (tenant_id, event_key, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, $2, 'order', $3, $4, $5::jsonb)
     ON CONFLICT (event_key) DO NOTHING`,
    [tenantId, `${eventType.toLowerCase()}:${orderId}`, orderId, eventType, JSON.stringify({ orderId, tenantId })],
  );
  return true;
}

export async function expirePendingOrders(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const expired = await client.query<{ tenant_id: string; id: string }>(
      `SELECT tenant_id, id
       FROM orders
       WHERE status = 'PENDING' AND expires_at <= NOW()
       ORDER BY expires_at
       FOR UPDATE SKIP LOCKED
       LIMIT 50`,
    );
    let count = 0;
    for (const order of expired.rows) {
      if (await releasePendingOrder(client, order.tenant_id, order.id, 'EXPIRED')) {
        count += 1;
      }
    }
    await client.query('COMMIT');
    return count;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
