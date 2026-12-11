import type { Request, Response } from 'express';
import { pool } from '../database/pool';
import { AppError } from '../errors/app-error';

export async function getTenantOverview(request: Request, response: Response): Promise<void> {
  const tenantId = request.tenantId;
  if (!tenantId) {
    throw new AppError(401, 'Tenant authentication required', 'TENANT_AUTH_REQUIRED');
  }

  const [metrics, inventory, failedPayments] = await Promise.all([
    pool.query<{
      orders_per_second: string;
      recent_orders: string;
      failed_orders: string;
      failure_rate: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 minute')::numeric / 60
           AS orders_per_second,
         COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '5 minutes') AS recent_orders,
         COUNT(*) FILTER (
           WHERE created_at >= NOW() - INTERVAL '5 minutes' AND status IN ('FAILED', 'EXPIRED')
         ) AS failed_orders,
         CASE
           WHEN COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '5 minutes') = 0 THEN 0
           ELSE COUNT(*) FILTER (
             WHERE created_at >= NOW() - INTERVAL '5 minutes' AND status IN ('FAILED', 'EXPIRED')
           )::numeric / COUNT(*) FILTER (
             WHERE created_at >= NOW() - INTERVAL '5 minutes'
           )
         END AS failure_rate
       FROM orders
       WHERE tenant_id = $1 AND created_at >= NOW() - INTERVAL '5 minutes'`,
      [tenantId],
    ),
    pool.query(
      `SELECT id, sku, name, stock, version
       FROM products
       WHERE tenant_id = $1 AND stock <= 10
       ORDER BY stock, name
       LIMIT 20`,
      [tenantId],
    ),
    pool.query(
      `SELECT payment.order_id, payment.status, payment.amount_cents,
              payment.currency, payment.failure_reason, payment.updated_at
       FROM payments payment
       WHERE payment.tenant_id = $1 AND payment.status = 'FAILED'
       ORDER BY payment.updated_at DESC
       LIMIT 20`,
      [tenantId],
    ),
  ]);
  const metric = metrics.rows[0];
  if (!metric) {
    throw new AppError(500, 'Could not load tenant metrics', 'METRICS_UNAVAILABLE');
  }

  response.status(200).json({
    windowSeconds: 300,
    ordersPerSecond: Number(metric.orders_per_second),
    failureRate: Number(metric.failure_rate),
    recentOrders: Number(metric.recent_orders),
    failedOrders: Number(metric.failed_orders),
    lowStockProducts: inventory.rows.map((product) => ({
      id: product.id,
      sku: product.sku,
      name: product.name,
      stock: product.stock,
      version: product.version,
    })),
    failedPayments: failedPayments.rows.map((payment) => ({
      orderId: payment.order_id,
      status: payment.status,
      amountCents: Number(payment.amount_cents),
      currency: payment.currency,
      reason: payment.failure_reason,
      updatedAt: payment.updated_at,
    })),
    deadLetterQueues: {
      visibleMessageCount: null,
      detail: 'Tenant API keys cannot inspect cross-tenant dead-letter queue messages.',
    },
  });
}
