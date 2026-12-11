import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import pino from 'pino';
import { pool } from './database';
import { createGatewayOrder, refundPayment } from './razorpay';

interface QueueEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
}

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const queueUrl = process.env.PAYMENT_QUEUE_URL;
const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.AWS_ENDPOINT_URL,
  credentials: process.env.AWS_ENDPOINT_URL
    ? { accessKeyId: 'test', secretAccessKey: 'test' }
    : undefined,
});
let stopping = false;

async function handleOrderCreated(event: QueueEvent): Promise<void> {
  const tenantId = String(event.payload.tenantId ?? '');
  const orderId = String(event.payload.orderId ?? '');
  if (!tenantId || !orderId) {
    throw new Error('ORDER_CREATED event is missing its tenant or order ID');
  }

  const client = await pool.connect();
  let transactionOpen = false;
  let payment: { id: string; gateway_order_ref: string | null; status: string } | undefined;
  let order: { status: string; total_cents: string; currency: string } | undefined;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const orderResult = await client.query<{
      status: string;
      total_cents: string;
      currency: string;
    }>(
      `SELECT status, total_cents, currency
       FROM orders
       WHERE tenant_id = $1 AND id = $2
       FOR UPDATE`,
      [tenantId, orderId],
    );
    order = orderResult.rows[0];
    if (!order || order.status !== 'PENDING') {
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    await client.query(
      `INSERT INTO payments (tenant_id, order_id, attempt_number, gateway, status, amount_cents, currency)
       VALUES ($1, $2, 1, 'razorpay', 'PENDING', $3, $4)
       ON CONFLICT (tenant_id, order_id, attempt_number) DO NOTHING`,
      [tenantId, orderId, order.total_cents, order.currency],
    );
    const paymentResult = await client.query<{
      id: string;
      gateway_order_ref: string | null;
      status: string;
    }>(
      `SELECT id, gateway_order_ref, status
       FROM payments
       WHERE tenant_id = $1 AND order_id = $2 AND attempt_number = 1
       FOR UPDATE`,
      [tenantId, orderId],
    );
    payment = paymentResult.rows[0];
    if (!payment) {
      throw new Error(`Payment row was not created for order ${orderId}`);
    }

    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      await client.query('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
  }

  if (!payment || !order || payment.gateway_order_ref || payment.status !== 'PENDING') {
    return;
  }

  const gatewayOrder = await createGatewayOrder({
    paymentId: payment.id,
    orderId,
    amountCents: Number(order.total_cents),
    currency: order.currency.trim(),
    tenantId,
  });
  const updateClient = await pool.connect();
  let updateTransactionOpen = false;
  try {
    await updateClient.query('BEGIN');
    updateTransactionOpen = true;
    const updated = await updateClient.query(
      `UPDATE payments
       SET gateway_order_ref = $2, updated_at = NOW()
       WHERE id = $1 AND gateway_order_ref IS NULL`,
      [payment.id, gatewayOrder.id],
    );
    if (updated.rowCount !== 1) {
      logger.warn({ paymentId: payment.id, orderId }, 'Gateway order reference was already set by another worker');
    }
    await updateClient.query('COMMIT');
    updateTransactionOpen = false;
  } catch (error) {
    if (updateTransactionOpen) {
      await updateClient.query('ROLLBACK');
    }
    throw error;
  } finally {
    updateClient.release();
  }
  logger.info({ orderId, tenantId, paymentId: payment.id }, 'Payment order prepared');
}

async function handleRefund(event: QueueEvent): Promise<void> {
  const paymentId = String(event.payload.paymentId ?? '');
  const gatewayPaymentRef = String(event.payload.gatewayPaymentRef ?? '');
  if (!paymentId || !gatewayPaymentRef) {
    throw new Error('PAYMENT_REQUIRES_REFUND event is missing payment references');
  }
  const paymentResult = await pool.query<{ status: string }>(
    'SELECT status FROM payments WHERE id = $1',
    [paymentId],
  );
  const payment = paymentResult.rows[0];
  if (!payment) {
    throw new Error(`Payment ${paymentId} was not found for refund`);
  }
  if (payment.status === 'REFUNDED') {
    return;
  }

  try {
    await refundPayment(gatewayPaymentRef);
  } catch (error) {
    const message = error && typeof error === 'object'
      ? [
        'message' in error ? error.message : undefined,
        'description' in error ? error.description : undefined,
        'error' in error && error.error && typeof error.error === 'object'
          && 'description' in error.error ? error.error.description : undefined,
      ].filter((value): value is string => typeof value === 'string').join(' ')
      : String(error);
    if (!/already (?:been )?fully refunded/i.test(message)) {
      throw error;
    }
    logger.info({ paymentId }, 'Payment was already fully refunded by the gateway');
  }
  await pool.query(
    `UPDATE payments SET status = 'REFUNDED', updated_at = NOW()
     WHERE id = $1`,
    [paymentId],
  );
  logger.warn({ paymentId }, 'Late payment refunded because its order was no longer pending');
}

async function handleMessage(body: string): Promise<void> {
  const event = JSON.parse(body) as QueueEvent;
  if (event.type === 'ORDER_CREATED') {
    await handleOrderCreated(event);
  } else if (event.type === 'PAYMENT_REQUIRES_REFUND') {
    await handleRefund(event);
  } else {
    throw new Error(`Unsupported payment queue event: ${event.type}`);
  }
}

async function consume(): Promise<void> {
  if (!queueUrl) {
    logger.error('PAYMENT_QUEUE_URL is required; payment consumer will not start');
    return;
  }

  while (!stopping) {
    try {
      const result = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 60,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }));

      for (const message of result.Messages ?? []) {
        if (!message.ReceiptHandle || !message.Body) continue;
        try {
          await handleMessage(message.Body);
          await sqs.send(new DeleteMessageCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
          }));
        } catch (error) {
          const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? 1);
          const visibilityTimeout = Math.min(900, 2 ** Math.min(receiveCount, 9));
          logger.error({ err: error, receiveCount, visibilityTimeout }, 'Payment event processing failed');
          await sqs.send(new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
            VisibilityTimeout: visibilityTimeout,
          }));
        }
      }
    } catch (error) {
      if (!stopping) {
        logger.error({ err: error }, 'Payment queue polling failed');
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  }
}

export function startQueueConsumer(): () => void {
  void consume().catch((error: unknown) => logger.fatal({ err: error }, 'Payment consumer stopped'));
  return () => {
    stopping = true;
    sqs.destroy();
  };
}
