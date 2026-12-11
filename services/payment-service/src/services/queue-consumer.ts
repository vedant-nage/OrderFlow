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
  try {
    await client.query('BEGIN');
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
    const order = orderResult.rows[0];
    if (!order || order.status !== 'PENDING') {
      await client.query('COMMIT');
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
    const payment = paymentResult.rows[0];
    if (!payment) {
      throw new Error(`Payment row was not created for order ${orderId}`);
    }

    if (!payment.gateway_order_ref && payment.status === 'PENDING') {
      const gatewayOrder = await createGatewayOrder({
        orderId,
        amountCents: Number(order.total_cents),
        currency: order.currency.trim(),
        tenantId,
      });
      await client.query(
        `UPDATE payments
         SET gateway_order_ref = $2, updated_at = NOW()
         WHERE id = $1`,
        [payment.id, gatewayOrder.id],
      );
    }

    await client.query('COMMIT');
    logger.info({ orderId, tenantId }, 'Payment order prepared');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function handleRefund(event: QueueEvent): Promise<void> {
  const paymentId = String(event.payload.paymentId ?? '');
  const gatewayPaymentRef = String(event.payload.gatewayPaymentRef ?? '');
  if (!paymentId || !gatewayPaymentRef) {
    throw new Error('PAYMENT_REQUIRES_REFUND event is missing payment references');
  }
  await refundPayment(gatewayPaymentRef);
  await pool.query(
    `UPDATE payments SET status = 'REFUNDED', updated_at = NOW()
     WHERE id = $1 AND status = 'SUCCEEDED'`,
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
