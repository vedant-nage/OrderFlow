import pino from 'pino';
import { createHmac } from 'node:crypto';
import { pool } from './database';
import { razorpay } from './razorpay';
import { processGatewayWebhook } from './payment-events';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
let stopping = false;

async function reconcileOnce(): Promise<void> {
  if (!razorpay) return;
  const pending = await pool.query<{
    gateway_order_ref: string;
    updated_at: Date;
    gateway: string;
    id: string;
  }>(
    `SELECT payment.id, payment.gateway_order_ref, payment.updated_at, payment.gateway
     FROM payments payment
     JOIN orders ON orders.tenant_id = payment.tenant_id AND orders.id = payment.order_id
     WHERE (
         (payment.status IN ('CREATED', 'PENDING', 'FAILED') AND orders.status = 'PENDING')
         OR payment.status = 'CANCELLED'
       )
       AND payment.gateway_order_ref IS NOT NULL
       AND payment.updated_at >= NOW() - INTERVAL '24 hours'
       AND COALESCE(payment.reconciled_at, payment.updated_at) < NOW() - INTERVAL '5 minutes'
     ORDER BY COALESCE(payment.reconciled_at, payment.updated_at)
     LIMIT 20`,
  );

  for (const payment of pending.rows) {
    try {
      const result = await razorpay.orders.fetchPayments(payment.gateway_order_ref);
      const payments = (result as unknown as {
        items?: Array<{
          id: string;
          order_id: string;
          status: string;
          amount: number;
          currency: string;
        }>;
      }).items ?? [];
      const settled = payments.find((candidate) => candidate.status === 'captured')
        ?? payments.find((candidate) => candidate.status === 'failed');
      if (!settled) {
        await pool.query(
          `UPDATE payments SET reconciled_at = NOW()
           WHERE id = $1 AND status IN ('CREATED', 'PENDING', 'FAILED', 'CANCELLED')`,
          [payment.id],
        );
        continue;
      }

      const event: Record<string, unknown> = {
        event: settled.status === 'captured' ? 'payment.captured' : 'payment.failed',
        payload: { payment: { entity: settled } },
      };
      const rawBody = Buffer.from(JSON.stringify(event));
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (!secret) {
        logger.warn('Reconciliation skipped because RAZORPAY_WEBHOOK_SECRET is not configured');
        return;
      }
      const signature = createHmac('sha256', secret).update(rawBody).digest('hex');
      await processGatewayWebhook(rawBody, signature, `reconcile-${settled.id}`);
      await pool.query(
        'UPDATE payments SET reconciled_at = NOW() WHERE id = $1',
        [payment.id],
      );
      logger.info({ gatewayOrderRef: payment.gateway_order_ref, status: settled.status }, 'Payment reconciled');
    } catch (error) {
      logger.error({ err: error, gatewayOrderRef: payment.gateway_order_ref }, 'Payment reconciliation failed');
      await pool.query(
        `UPDATE payments SET reconciled_at = NOW()
         WHERE id = $1 AND status IN ('CREATED', 'PENDING', 'FAILED', 'CANCELLED')`,
        [payment.id],
      );
    }
  }
}

export function startReconciliation(): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (stopping || running) return;
    running = true;
    void reconcileOnce()
      .catch((error: unknown) => logger.error({ err: error }, 'Reconciliation job failed'))
      .finally(() => { running = false; });
  }, 60_000);
  timer.unref();
  return () => {
    stopping = true;
    clearInterval(timer);
  };
}
