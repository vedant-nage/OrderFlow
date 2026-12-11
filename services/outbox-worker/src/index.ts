import http from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  GetQueueAttributesCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { Pool } from 'pg';
import pino from 'pino';
import { Gauge, Registry, collectDefaultMetrics } from 'prom-client';

interface OutboxEvent {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
  attempts: number;
}

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.AWS_ENDPOINT_URL,
  credentials: process.env.AWS_ENDPOINT_URL
    ? { accessKeyId: 'test', secretAccessKey: 'test' }
    : undefined,
});
const queueUrls = {
  payments: process.env.PAYMENT_QUEUE_URL,
  notifications: process.env.NOTIFICATION_QUEUE_URL,
};
const deadLetterQueueUrls = {
  payments: process.env.PAYMENT_DLQ_URL,
  notifications: process.env.NOTIFICATION_DLQ_URL,
};
const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });
const deadLetterMessages = new Gauge({
  name: 'orderflow_dlq_visible_messages',
  help: 'Approximate number of visible messages in each OrderFlow dead-letter queue',
  labelNames: ['queue'],
  registers: [metricsRegistry],
});
let stopping = false;
const healthServer = http.createServer(async (request, response) => {
  if (request.url === '/metrics') {
    response.writeHead(200, { 'content-type': metricsRegistry.contentType });
    response.end(await metricsRegistry.metrics());
    return;
  }
  if (request.url !== '/health') {
    response.writeHead(404).end();
    return;
  }
  try {
    await pool.query('SELECT 1');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok', service: 'outbox-worker' }));
  } catch (error) {
    logger.error({ err: error }, 'Outbox health check failed');
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'unavailable', service: 'outbox-worker' }));
  }
});
const healthPort = Number(process.env.PORT ?? 3004);
healthServer.listen(healthPort, '0.0.0.0', () => {
  logger.info({ port: healthPort }, 'Outbox worker health endpoint started');
});

async function updateDeadLetterMetrics(): Promise<void> {
  for (const [queue, queueUrl] of Object.entries(deadLetterQueueUrls)) {
    if (!queueUrl) continue;
    const result = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages'],
    }));
    deadLetterMessages.set({ queue }, Number(result.Attributes?.ApproximateNumberOfMessages ?? 0));
  }
}

void updateDeadLetterMetrics().catch((error: unknown) =>
  logger.error({ err: error }, 'Initial DLQ metrics collection failed'),
);
const metricsTimer = setInterval(() => {
  void updateDeadLetterMetrics().catch((error: unknown) =>
    logger.error({ err: error }, 'DLQ metrics collection failed'),
  );
}, 15_000);
metricsTimer.unref();

function queueFor(eventType: string): string | undefined {
  if (eventType === 'ORDER_CREATED' || eventType === 'PAYMENT_REQUIRES_REFUND') {
    return queueUrls.payments;
  }
  if (
    eventType === 'ORDER_CONFIRMED' ||
    eventType === 'ORDER_EXPIRED' ||
    eventType === 'ORDER_FAILED'
  ) return queueUrls.notifications;
  return undefined;
}

async function claimEvents(limit: number): Promise<OutboxEvent[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<OutboxEvent>(
      `WITH candidates AS (
         SELECT id
         FROM outbox_events
         WHERE (status = 'PENDING' AND available_at <= NOW())
            OR (status = 'PROCESSING' AND locked_at < NOW() - INTERVAL '2 minutes')
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       UPDATE outbox_events event
       SET status = 'PROCESSING', locked_at = NOW(), attempts = attempts + 1
       FROM candidates
       WHERE event.id = candidates.id
       RETURNING event.id, event.event_type, event.payload, event.attempts`,
      [limit],
    );
    await client.query('COMMIT');
    return result.rows;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function dispatch(event: OutboxEvent): Promise<void> {
  const queueUrl = queueFor(event.event_type);
  if (!queueUrl) {
    throw new Error(`No SQS destination configured for outbox event ${event.event_type}`);
  }
  await sqs.send(new SendMessageCommand({
    QueueUrl: queueUrl,
    MessageBody: JSON.stringify({
      id: event.id,
      type: event.event_type,
      payload: event.payload,
      occurredAt: new Date().toISOString(),
    }),
    MessageAttributes: {
      eventId: { DataType: 'String', StringValue: event.id },
      eventType: { DataType: 'String', StringValue: event.event_type },
    },
  }));
  await pool.query(
    `UPDATE outbox_events
     SET status = 'PUBLISHED', published_at = NOW(), locked_at = NULL, last_error = NULL
     WHERE id = $1 AND status = 'PROCESSING'`,
    [event.id],
  );
  logger.info({ eventId: event.id, eventType: event.event_type }, 'Outbox event published');
}

async function retry(event: OutboxEvent, error: unknown): Promise<void> {
  const delaySeconds = Math.min(3600, 2 ** Math.min(event.attempts, 11));
  const detail = error instanceof Error ? error.message : String(error);
  await pool.query(
    `UPDATE outbox_events
     SET status = 'PENDING', locked_at = NULL,
         available_at = NOW() + ($2 * INTERVAL '1 second'),
         last_error = $3
     WHERE id = $1 AND status = 'PROCESSING'`,
    [event.id, delaySeconds, detail.slice(0, 4000)],
  );
  logger.error({ err: error, eventId: event.id, delaySeconds }, 'Outbox publish failed');
}

async function poll(): Promise<void> {
  while (!stopping) {
    try {
      const events = await claimEvents(20);
      if (events.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        continue;
      }

      for (const event of events) {
        if (stopping) break;
        try {
          await dispatch(event);
        } catch (error) {
          await retry(event, error);
        }
      }
    } catch (error) {
      logger.error({ err: error }, 'Outbox polling failed');
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal, shutdownId: randomUUID() }, 'Stopping outbox worker');
  clearInterval(metricsTimer);
  try {
    await new Promise<void>((resolve, reject) => {
      healthServer.close((error) => error ? reject(error) : resolve());
    });
    await pool.end();
  } catch (error) {
    logger.error({ err: error }, 'Outbox worker shutdown failed');
    process.exitCode = 1;
  } finally {
    sqs.destroy();
  }
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

poll().catch((error: unknown) => {
  logger.fatal({ err: error }, 'Outbox worker stopped unexpectedly');
  process.exitCode = 1;
  void shutdown('worker-error');
});
