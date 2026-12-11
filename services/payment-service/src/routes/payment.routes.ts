import { createHash, createHmac } from 'node:crypto';
import express, { Router } from 'express';
import { pool } from '../services/database';
import { processGatewayWebhook, webhookStatusCode } from '../services/payment-events';
import { paymentProvider, razorpay } from '../services/razorpay';

const router = Router();
router.get('/', async (request, response, next) => {
  try {
    const apiKey = request.header('x-api-key');
    if (!apiKey || apiKey.length > 256) {
      response.status(401).json({ error: 'A valid X-API-Key header is required' });
      return;
    }
    const tenantResult = await pool.query<{ id: string }>(
      `SELECT id FROM tenants WHERE api_key_hash = $1 AND is_active = TRUE`,
      [createHash('sha256').update(apiKey).digest()],
    );
    const tenant = tenantResult.rows[0];
    if (!tenant) {
      response.status(401).json({ error: 'Invalid tenant API key' });
      return;
    }
    const status = request.query.status;
    const validStatuses = ['CREATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED'];
    if (status !== undefined && (typeof status !== 'string' || !validStatuses.includes(status))) {
      response.status(400).json({ error: 'Invalid payment status filter' });
      return;
    }
    const result = await pool.query(
      `SELECT payment.order_id, payment.status, payment.amount_cents,
              payment.currency, payment.gateway_order_ref, payment.failure_reason,
              payment.updated_at
       FROM payments payment
       WHERE payment.tenant_id = $1 AND ($2::payment_status IS NULL OR payment.status = $2)
       ORDER BY payment.updated_at DESC
       LIMIT 100`,
      [tenant.id, status ?? null],
    );
    response.status(200).json({
      payments: result.rows.map((payment) => ({
        orderId: payment.order_id,
        status: payment.status,
        amountCents: Number(payment.amount_cents),
        currency: payment.currency,
        gatewayOrderId: payment.gateway_order_ref,
        failureReason: payment.failure_reason,
        updatedAt: payment.updated_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.post('/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (request, response) => {
  try {
    if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
      response.status(503).json({ error: 'Payment webhook is not configured' });
      return;
    }
    if (!Buffer.isBuffer(request.body)) {
      response.status(400).json({ error: 'Expected raw JSON webhook body' });
      return;
    }
    const signature = request.header('x-razorpay-signature');
    if (!signature) {
      response.status(401).json({ error: 'Missing Razorpay signature' });
      return;
    }
    const result = await processGatewayWebhook(
      request.body,
      signature,
      request.header('x-razorpay-event-id') ?? undefined,
    );
    response.status(200).json({ received: true, duplicate: result.duplicate });
  } catch (error) {
    const statusCode = webhookStatusCode(error);
    request.log?.error({ err: error }, 'Razorpay webhook processing failed');
    response.status(statusCode).json({
      error: statusCode >= 500 ? 'Webhook processing failed' : (error instanceof Error ? error.message : 'Invalid webhook'),
    });
  }
});

router.post('/:orderId/mock-complete', async (request, response, next) => {
  try {
    if (process.env.NODE_ENV === 'production' || paymentProvider !== 'mock') {
      response.status(404).json({ error: 'Not found' });
      return;
    }
    const apiKey = request.header('x-api-key');
    if (!apiKey || apiKey.length > 256) {
      response.status(401).json({ error: 'A valid X-API-Key header is required' });
      return;
    }
    const tenantResult = await pool.query<{ id: string }>(
      `SELECT id FROM tenants WHERE api_key_hash = $1 AND is_active = TRUE`,
      [createHash('sha256').update(apiKey).digest()],
    );
    const tenant = tenantResult.rows[0];
    if (!tenant) {
      response.status(401).json({ error: 'Invalid tenant API key' });
      return;
    }
    const orderId = request.params.orderId;
    if (
      typeof orderId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)
    ) {
      response.status(400).json({ error: 'Order ID must be a valid UUID' });
      return;
    }
    const paymentResult = await pool.query<{
      gateway_order_ref: string;
      amount_cents: string;
      currency: string;
    }>(
      `SELECT gateway_order_ref, amount_cents, currency
       FROM payments payment
       JOIN orders ON orders.tenant_id = payment.tenant_id AND orders.id = payment.order_id
       WHERE payment.tenant_id = $1 AND payment.order_id = $2
         AND payment.status IN ('PENDING', 'FAILED')
         AND orders.status = 'PENDING'
       ORDER BY payment.attempt_number DESC
       LIMIT 1`,
      [tenant.id, orderId],
    );
    const payment = paymentResult.rows[0];
    if (!payment?.gateway_order_ref) {
      response.status(404).json({ error: 'Pending mock payment not found' });
      return;
    }

    const body = Buffer.from(JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: `mock_payment_${orderId}`,
            order_id: payment.gateway_order_ref,
            amount: Number(payment.amount_cents),
            currency: payment.currency.trim(),
            status: 'captured',
          },
        },
      },
    }));
    const secret = process.env.MOCK_WEBHOOK_SECRET ?? 'local-orderflow-webhook-secret';
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const result = await processGatewayWebhook(body, signature, `mock-${orderId}`, secret);
    response.status(200).json({ received: true, duplicate: result.duplicate });
  } catch (error) {
    next(error);
  }
});

router.get('/:orderId', async (request, response, next) => {
  try {
  const apiKey = request.header('x-api-key');
  if (!apiKey || apiKey.length > 256) {
    response.status(401).json({ error: 'A valid X-API-Key header is required' });
    return;
  }
  const tenantResult = await pool.query<{ id: string }>(
    `SELECT id FROM tenants
     WHERE api_key_hash = $1 AND is_active = TRUE`,
    [createHash('sha256').update(apiKey).digest()],
  );
  const tenant = tenantResult.rows[0];
  if (!tenant) {
    response.status(401).json({ error: 'Invalid tenant API key' });
    return;
  }
  if (
    typeof request.params.orderId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.params.orderId)
  ) {
    response.status(400).json({ error: 'Order ID must be a valid UUID' });
    return;
  }

  const paymentResult = await pool.query<{
    gateway_order_ref: string | null;
    status: string;
    amount_cents: string;
    currency: string;
  }>(
    `SELECT payment.gateway_order_ref, payment.status, payment.amount_cents, payment.currency
     FROM payments payment
     JOIN orders ON orders.tenant_id = payment.tenant_id AND orders.id = payment.order_id
     WHERE payment.tenant_id = $1 AND payment.order_id = $2
     ORDER BY payment.attempt_number DESC
     LIMIT 1`,
    [tenant.id, request.params.orderId],
  );
  const payment = paymentResult.rows[0];
  if (!payment) {
    response.status(404).json({ error: 'Payment is not available for this order yet' });
    return;
  }
  response.status(200).json({
    orderId: request.params.orderId,
    status: payment.status,
    gateway: paymentProvider,
    gatewayOrderId: payment.gateway_order_ref,
    keyId: paymentProvider === 'razorpay' ? process.env.RAZORPAY_KEY_ID : undefined,
    amountCents: Number(payment.amount_cents),
    currency: payment.currency,
  });
  } catch (error) {
    next(error);
  }
});

export default router;
