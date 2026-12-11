import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import nodemailer from 'nodemailer';
import pino from 'pino';
import { pool } from './database';

interface NotificationEvent {
  id: string;
  type: string;
  payload: {
    tenantId?: string;
    orderId?: string;
  };
}

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const queueUrl = process.env.NOTIFICATION_QUEUE_URL;
const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.AWS_ENDPOINT_URL,
  credentials: process.env.AWS_ENDPOINT_URL
    ? { accessKeyId: 'test', secretAccessKey: 'test' }
    : undefined,
});
const smtpUrl = process.env.SMTP_URL;
const mailer = smtpUrl ? nodemailer.createTransport(smtpUrl) : undefined;
let stopping = false;

async function handleEvent(raw: string): Promise<void> {
  const event = JSON.parse(raw) as NotificationEvent;
  if (!event.id || !event.payload?.tenantId || !event.payload?.orderId) {
    throw new Error('Notification event is missing its ID, tenant, or order ID');
  }
  if (!['ORDER_CONFIRMED', 'ORDER_EXPIRED', 'ORDER_FAILED'].includes(event.type)) {
    throw new Error(`Unsupported notification event type ${event.type}`);
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [event.id]);
    const alreadyProcessed = await client.query(
      `SELECT 1 FROM consumer_events
       WHERE consumer_name = 'notification-service' AND event_id = $1`,
      [event.id],
    );
    if (alreadyProcessed.rowCount) {
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    const orderResult = await client.query<{
      customer_email: string | null;
      user_id: string;
      status: string;
    }>(
      `SELECT customer_email, user_id, status
       FROM orders
       WHERE tenant_id = $1 AND id = $2`,
      [event.payload.tenantId, event.payload.orderId],
    );
    const order = orderResult.rows[0];
    if (!order) {
      throw new Error(`Order ${event.payload.orderId} was not found for notification`);
    }

    await client.query(
      `INSERT INTO notification_deliveries
         (event_id, tenant_id, order_id, recipient, status, attempts)
       VALUES ($1, $2, $3, $4, 'PENDING', 0)
       ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.payload.tenantId, event.payload.orderId, order.customer_email],
    );
    const deliveryResult = await client.query<{ status: string }>(
      'SELECT status FROM notification_deliveries WHERE event_id = $1 FOR UPDATE',
      [event.id],
    );
    const delivery = deliveryResult.rows[0];
    if (!delivery || delivery.status === 'SENT' || delivery.status === 'SKIPPED') {
      await client.query(
        `INSERT INTO consumer_events (consumer_name, event_id)
         VALUES ('notification-service', $1) ON CONFLICT DO NOTHING`,
        [event.id],
      );
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    if (!order.customer_email || !mailer) {
      await client.query(
        `UPDATE notification_deliveries
         SET status = 'SKIPPED', attempts = attempts + 1, last_error = $2
         WHERE event_id = $1`,
        [
          event.id,
          !order.customer_email ? 'Customer email was not provided' : 'SMTP_URL is not configured',
        ],
      );
      await client.query(
        `INSERT INTO consumer_events (consumer_name, event_id)
         VALUES ('notification-service', $1) ON CONFLICT DO NOTHING`,
        [event.id],
      );
      await client.query('COMMIT');
      transactionOpen = false;
      logger.info({ eventId: event.id, orderId: event.payload.orderId }, 'Email delivery skipped');
      return;
    }

    const subject = event.type === 'ORDER_CONFIRMED'
      ? 'Your OrderFlow order is confirmed'
      : `Your OrderFlow order is ${event.type === 'ORDER_EXPIRED' ? 'expired' : 'failed'}`;
    try {
      await mailer.sendMail({
        from: process.env.MAIL_FROM ?? 'orders@orderflow.local',
        to: order.customer_email,
        subject,
        text: `Order ${event.payload.orderId} status: ${event.type.replace('ORDER_', '')}.`,
      });
    } catch (error) {
      await client.query(
        `UPDATE notification_deliveries
         SET attempts = attempts + 1, last_error = $2
         WHERE event_id = $1 AND status = 'PENDING'`,
        [event.id, error instanceof Error ? error.message.slice(0, 2000) : String(error)],
      );
      await client.query('COMMIT');
      transactionOpen = false;
      throw error;
    }
    await client.query(
      `UPDATE notification_deliveries
       SET status = 'SENT', attempts = attempts + 1, sent_at = NOW(), last_error = NULL
       WHERE event_id = $1`,
      [event.id],
    );
    await client.query(
      `INSERT INTO consumer_events (consumer_name, event_id)
       VALUES ('notification-service', $1) ON CONFLICT DO NOTHING`,
      [event.id],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    logger.info({ eventId: event.id, orderId: event.payload.orderId }, 'Order notification sent');
  } catch (error) {
    if (transactionOpen) {
      await client.query('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
  }
}

async function consume(): Promise<void> {
  if (!queueUrl) {
    logger.error('NOTIFICATION_QUEUE_URL is required; notification consumer will not start');
    return;
  }
  while (!stopping) {
    try {
      const received = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 60,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }));
      for (const message of received.Messages ?? []) {
        if (!message.ReceiptHandle || !message.Body) continue;
        try {
          await handleEvent(message.Body);
          await sqs.send(new DeleteMessageCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
          }));
        } catch (error) {
          const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? 1);
          const visibilityTimeout = Math.min(900, 2 ** Math.min(receiveCount, 9));
          logger.error({ err: error, receiveCount, visibilityTimeout }, 'Notification delivery failed; queue retry scheduled');
          await sqs.send(new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
            VisibilityTimeout: visibilityTimeout,
          }));
        }
      }
    } catch (error) {
      if (!stopping) {
        logger.error({ err: error }, 'Notification queue polling failed');
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  }
}

export function startNotificationConsumer(): () => void {
  void consume().catch((error: unknown) =>
    logger.fatal({ err: error }, 'Notification consumer stopped unexpectedly'),
  );
  return () => {
    stopping = true;
    sqs.destroy();
  };
}
