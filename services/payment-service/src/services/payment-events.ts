import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from './database';
import { releasePendingOrder } from './order-state';

export interface GatewayEvent {
  event: string;
  payload?: {
    payment?: { entity?: Record<string, unknown> };
    order?: { entity?: Record<string, unknown> };
  };
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signature: string,
  secretOverride?: string,
): boolean {
  const secret = secretOverride ?? process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error('RAZORPAY_WEBHOOK_SECRET is required to accept payment webhooks');
  }
  const hmac = createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex') as string;
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(hmac);
  return providedBuffer.length === expectedBuffer.length && timingSafeEqual(providedBuffer, expectedBuffer);
}

export async function processGatewayWebhook(
  rawBody: Buffer,
  signature: string,
  eventId: string | undefined,
  secretOverride?: string,
): Promise<{ duplicate: boolean }> {
  if (!verifyWebhookSignature(rawBody, signature, secretOverride)) {
    const error = new Error('Invalid Razorpay webhook signature');
    Object.assign(error, { statusCode: 401 });
    throw error;
  }

  if (eventId !== undefined && (eventId.length === 0 || eventId.length > 255)) {
    const error = new Error('Webhook event ID must be between 1 and 255 characters');
    Object.assign(error, { statusCode: 400 });
    throw error;
  }
  const eventKey = eventId ?? createHash('sha256').update(rawBody).digest('hex');
  const payloadHash = createHash('sha256').update(rawBody).digest();
  let event: GatewayEvent;
  try {
    event = JSON.parse(rawBody.toString('utf8')) as GatewayEvent;
  } catch {
    const error = new Error('Webhook body must be valid JSON');
    Object.assign(error, { statusCode: 400 });
    throw error;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insertedEvent = await client.query(
      `INSERT INTO webhook_events (gateway, event_id, payload_hash)
       VALUES ('razorpay', $1, $2)
       ON CONFLICT (gateway, event_id) DO NOTHING
       RETURNING event_id`,
      [eventKey, payloadHash],
    );
    if (insertedEvent.rowCount === 0) {
      const previous = await client.query<{ payload_hash: Buffer }>(
        `SELECT payload_hash FROM webhook_events
         WHERE gateway = 'razorpay' AND event_id = $1`,
        [eventKey],
      );
      if (previous.rows[0] && !previous.rows[0].payload_hash.equals(payloadHash)) {
        throw new Error('Webhook event ID was reused with a different payload');
      }
      await client.query('COMMIT');
      return { duplicate: true };
    }

    await applyGatewayEvent(client, event);
    await client.query('COMMIT');
    return { duplicate: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function applyGatewayEvent(client: PoolClient, event: GatewayEvent): Promise<void> {
  const paymentEntity = event.payload?.payment?.entity;
  const orderEntity = event.payload?.order?.entity;
  const gatewayOrderRef = String(paymentEntity?.order_id ?? orderEntity?.id ?? '');
  const gatewayPaymentRef = String(paymentEntity?.id ?? '');
  if (!gatewayOrderRef || !['payment.captured', 'payment.failed'].includes(event.event)) {
    return;
  }

  const result = await client.query<{
    id: string;
    tenant_id: string;
    order_id: string;
    amount_cents: string;
    currency: string;
  }>(
    `SELECT id, tenant_id, order_id, amount_cents, currency
     FROM payments
     WHERE gateway = 'razorpay' AND gateway_order_ref = $1
     `,
    [gatewayOrderRef],
  );
  const payment = result.rows[0];
  if (!payment) {
    throw new Error(`Payment record not found for gateway order ${gatewayOrderRef}`);
  }

  const orderResult = await client.query<{ status: string; expires_at: Date }>(
    `SELECT status, expires_at FROM orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [payment.tenant_id, payment.order_id],
  );
  const order = orderResult.rows[0];
  if (!order) {
    throw new Error(`Order ${payment.order_id} was not found for payment`);
  }
  const lockedPaymentResult = await client.query<{ id: string; gateway_payment_ref: string | null }>(
    `SELECT id, gateway_payment_ref FROM payments WHERE id = $1 FOR UPDATE`,
    [payment.id],
  );
  const lockedPayment = lockedPaymentResult.rows[0];
  if (!lockedPayment) {
    throw new Error(`Payment ${payment.id} was not found`);
  }

  const succeeded = event.event === 'payment.captured';
  if (succeeded) {
    if (!gatewayPaymentRef) {
      throw new Error('Captured payment webhook is missing the gateway payment ID');
    }
    if (
      Number(paymentEntity?.amount) !== Number(payment.amount_cents) ||
      String(paymentEntity?.currency) !== payment.currency.trim()
    ) {
      throw new Error('Gateway payment amount or currency does not match the order');
    }

    if (
      order.status === 'CONFIRMED' &&
      lockedPayment.gateway_payment_ref === gatewayPaymentRef
    ) {
      return;
    }

    if (order.status === 'PENDING' && order.expires_at.getTime() <= Date.now()) {
      await releasePendingOrder(client, payment.tenant_id, payment.order_id, 'EXPIRED');
    }

    await client.query(
      `UPDATE payments
       SET status = 'SUCCEEDED', gateway_payment_ref = $2, updated_at = NOW()
       WHERE id = $1`,
      [payment.id, gatewayPaymentRef],
    );
    const confirmed = await client.query(
      `UPDATE orders SET status = 'CONFIRMED', updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2 AND status = 'PENDING'`,
      [payment.tenant_id, payment.order_id],
    );
    if (confirmed.rowCount === 1) {
      await client.query(
        `INSERT INTO outbox_events
           (tenant_id, event_key, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, $2, 'order', $3, 'ORDER_CONFIRMED', $4::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          payment.tenant_id,
          `order-confirmed:${payment.order_id}`,
          payment.order_id,
          JSON.stringify({ tenantId: payment.tenant_id, orderId: payment.order_id }),
        ],
      );
    } else {
      await client.query(
        `INSERT INTO outbox_events
           (tenant_id, event_key, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, $2, 'order', $3, 'PAYMENT_REQUIRES_REFUND', $4::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          payment.tenant_id,
          `late-payment-refund:${payment.id}`,
          payment.order_id,
          JSON.stringify({ paymentId: payment.id, gatewayPaymentRef, tenantId: payment.tenant_id }),
        ],
      );
    }
    return;
  }

  await client.query(
    `UPDATE payments SET status = 'FAILED', failure_reason = $2, updated_at = NOW()
     WHERE id = $1 AND status <> 'SUCCEEDED'`,
    [payment.id, String(paymentEntity?.error_description ?? 'Payment failed').slice(0, 2000)],
  );
  await releasePendingOrder(client, payment.tenant_id, payment.order_id, 'FAILED');
}

export function webhookStatusCode(error: unknown): number {
  if (error && typeof error === 'object' && 'statusCode' in error) {
    const statusCode = error.statusCode;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode <= 599) {
      return statusCode;
    }
  }
  return 500;
}
