import { createHash, createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/services/database';
import { expirePendingOrders } from '../../src/services/order-state';
import { processGatewayWebhook } from '../../src/services/payment-events';

const enabled = Boolean(process.env.DATABASE_URL);
const suite = describe.skipIf(!enabled);
const webhookSecret = 'payment-integration-test-secret';
const amountCents = 1500;
const currency = 'INR';

suite('payment flow integration', () => {
  let tenantId: string;
  let productId: string;
  let orderId: string;
  let paymentId: string;
  let gatewayOrderRef: string;
  let eventIds: string[];

  beforeEach(async () => {
    tenantId = randomUUID();
    productId = randomUUID();
    orderId = randomUUID();
    paymentId = randomUUID();
    gatewayOrderRef = `order_${randomUUID()}`;
    eventIds = [];
    const apiKey = `test_${randomUUID()}`;

    await pool.query(
      `INSERT INTO tenants (id, name, api_key_prefix, api_key_hash)
       VALUES ($1, 'Payment integration test tenant', $2, $3)`,
      [tenantId, apiKey.slice(0, 12), createHash('sha256').update(apiKey).digest()],
    );
    await pool.query(
      `INSERT INTO products (id, tenant_id, sku, name, price_cents, currency, stock)
       VALUES ($1, $2, $3, 'Integration product', $4, $5, 3)`,
      [productId, tenantId, `payment-${productId}`, amountCents, currency],
    );
  });

  afterEach(async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (eventIds.length) {
        await client.query(
          `DELETE FROM webhook_events
           WHERE gateway = 'razorpay' AND event_id = ANY($1::varchar[])`,
          [eventIds],
        );
      }
      if (tenantId) {
        // Remove product references before tenant cascades delete products.
        await client.query('DELETE FROM order_items WHERE tenant_id = $1', [tenantId]);
        await client.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  async function seedOrder(input: {
    orderStatus: 'PENDING' | 'EXPIRED';
    paymentStatus: 'PENDING' | 'CANCELLED';
    expiresAt: Date;
    stock: number;
  }): Promise<void> {
    await pool.query('UPDATE products SET stock = $1 WHERE tenant_id = $2 AND id = $3', [
      input.stock,
      tenantId,
      productId,
    ]);
    await pool.query(
      `INSERT INTO orders
         (id, tenant_id, user_id, status, currency, subtotal_cents, total_cents, expires_at)
       VALUES ($1, $2, 'payment-test-user', $3::order_status, $4, $5, $5, $6)`,
      [orderId, tenantId, input.orderStatus, currency, amountCents, input.expiresAt],
    );
    await pool.query(
      `INSERT INTO order_items
         (tenant_id, order_id, product_id, product_sku, product_name,
          quantity, unit_price_cents, line_total_cents)
       VALUES ($1, $2, $3, $4, 'Integration product', 2, $5::BIGINT, $5::BIGINT * 2::BIGINT)`,
      [tenantId, orderId, productId, `payment-${productId}`, amountCents],
    );
    await pool.query(
      `INSERT INTO payments
         (id, tenant_id, order_id, attempt_number, gateway, status, amount_cents, currency, gateway_order_ref)
       VALUES ($1, $2, $3, 1, 'razorpay', $4::payment_status, $5, $6, $7)`,
      [paymentId, tenantId, orderId, input.paymentStatus, amountCents, currency, gatewayOrderRef],
    );
  }

  function signedWebhook(
    event: 'payment.failed' | 'payment.captured',
    paymentId: string,
    status: 'failed' | 'captured',
    details: Record<string, unknown> = {},
  ): { rawBody: Buffer; signature: string; eventId: string } {
    const eventId = randomUUID();
    eventIds.push(eventId);
    const rawBody = Buffer.from(JSON.stringify({
      event,
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: gatewayOrderRef,
            amount: amountCents,
            currency,
            status,
            ...details,
          },
        },
      },
    }));
    return {
      rawBody,
      signature: createHmac('sha256', webhookSecret).update(rawBody).digest('hex'),
      eventId,
    };
  }

  it('expires a pending order, restores stock, cancels payment, and emits an expiry event', async () => {
    await seedOrder({
      orderStatus: 'PENDING',
      paymentStatus: 'PENDING',
      expiresAt: new Date(Date.now() - 60_000),
      stock: 3,
    });

    expect(await expirePendingOrders()).toBeGreaterThanOrEqual(1);

    const result = await pool.query<{
      order_status: string;
      stock: number;
      payment_status: string;
      expiry_events: string;
    }>(
      `SELECT orders.status AS order_status, products.stock,
              payments.status AS payment_status,
              (SELECT COUNT(*)::text FROM outbox_events
               WHERE tenant_id = orders.tenant_id AND aggregate_id = orders.id
                 AND event_type = 'ORDER_EXPIRED') AS expiry_events
       FROM orders
       JOIN products ON products.tenant_id = orders.tenant_id AND products.id = $2
       JOIN payments ON payments.tenant_id = orders.tenant_id AND payments.order_id = orders.id
       WHERE orders.tenant_id = $1 AND orders.id = $3`,
      [tenantId, productId, orderId],
    );

    expect(result.rows[0]).toMatchObject({
      order_status: 'EXPIRED',
      stock: 5,
      payment_status: 'CANCELLED',
      expiry_events: '1',
    });
  });

  it('keeps an order pending after a failed attempt and confirms a later capture', async () => {
    await seedOrder({
      orderStatus: 'PENDING',
      paymentStatus: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000),
      stock: 3,
    });
    const failed = signedWebhook('payment.failed', `pay_failed_${paymentId}`, 'failed', {
      error_description: 'Card declined',
    });

    await processGatewayWebhook(failed.rawBody, failed.signature, failed.eventId, webhookSecret);

    const afterFailure = await pool.query<{ order_status: string; payment_status: string }>(
      `SELECT orders.status AS order_status, payments.status AS payment_status
       FROM orders JOIN payments
         ON payments.tenant_id = orders.tenant_id AND payments.order_id = orders.id
       WHERE orders.tenant_id = $1 AND orders.id = $2`,
      [tenantId, orderId],
    );
    expect(afterFailure.rows[0]).toEqual({ order_status: 'PENDING', payment_status: 'FAILED' });

    const captured = signedWebhook('payment.captured', `pay_captured_${paymentId}`, 'captured');
    await processGatewayWebhook(captured.rawBody, captured.signature, captured.eventId, webhookSecret);

    const afterCapture = await pool.query<{ order_status: string; payment_status: string }>(
      `SELECT orders.status AS order_status, payments.status AS payment_status
       FROM orders JOIN payments
         ON payments.tenant_id = orders.tenant_id AND payments.order_id = orders.id
       WHERE orders.tenant_id = $1 AND orders.id = $2`,
      [tenantId, orderId],
    );
    expect(afterCapture.rows[0]).toEqual({ order_status: 'CONFIRMED', payment_status: 'SUCCEEDED' });
  });

  it('keeps an expired order expired and queues a refund for a late capture', async () => {
    await seedOrder({
      orderStatus: 'EXPIRED',
      paymentStatus: 'CANCELLED',
      expiresAt: new Date(Date.now() - 60_000),
      stock: 5,
    });
    const captured = signedWebhook('payment.captured', `pay_late_${paymentId}`, 'captured');

    await processGatewayWebhook(captured.rawBody, captured.signature, captured.eventId, webhookSecret);

    const result = await pool.query<{ status: string; refund_events: string }>(
      `SELECT orders.status,
              (SELECT COUNT(*)::text FROM outbox_events
               WHERE tenant_id = orders.tenant_id AND aggregate_id = orders.id
                 AND event_type = 'PAYMENT_REQUIRES_REFUND') AS refund_events
       FROM orders WHERE tenant_id = $1 AND id = $2`,
      [tenantId, orderId],
    );
    expect(result.rows[0]).toEqual({ status: 'EXPIRED', refund_events: '1' });
  });

  it('returns duplicate for a repeated webhook event without changing payment state', async () => {
    await seedOrder({
      orderStatus: 'PENDING',
      paymentStatus: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000),
      stock: 3,
    });
    const failed = signedWebhook('payment.failed', `pay_failed_${paymentId}`, 'failed', {
      error_description: 'Card declined',
    });

    expect(
      await processGatewayWebhook(failed.rawBody, failed.signature, failed.eventId, webhookSecret),
    ).toEqual({ duplicate: false });
    const before = await pool.query<{ status: string; failure_reason: string; updated_at: Date }>(
      'SELECT status, failure_reason, updated_at FROM payments WHERE id = $1',
      [paymentId],
    );

    expect(
      await processGatewayWebhook(failed.rawBody, failed.signature, failed.eventId, webhookSecret),
    ).toEqual({ duplicate: true });
    const after = await pool.query<{ status: string; failure_reason: string; updated_at: Date }>(
      'SELECT status, failure_reason, updated_at FROM payments WHERE id = $1',
      [paymentId],
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });
});
