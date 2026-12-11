import http from 'node:http';
import { randomUUID } from 'node:crypto';
import express from 'express';
import pino from 'pino';
import pinoHttp from 'pino-http';
import { pool } from './services/database';
import { startNotificationConsumer } from './services/queue-consumer';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const app = express();
app.disable('x-powered-by');
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);
app.use((request, response, next) => {
  const origin = request.header('origin');
  if (origin && !allowedOrigins.has(origin)) {
    response.status(403).json({ error: 'Origin is not allowed' });
    return;
  }
  if (origin) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (request.method === 'OPTIONS') {
    response.status(204).end();
    return;
  }
  next();
});
app.use(pinoHttp({
  genReqId(request, response) {
    const suppliedId = request.headers['x-request-id'];
    const requestId = typeof suppliedId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedId)
      ? suppliedId
      : randomUUID();
    response.setHeader('X-Request-ID', requestId);
    return requestId;
  },
  serializers: {
    req(request) {
      return { id: request.id, method: request.method, url: request.url };
    },
  },
}));
app.get('/health', async (_request, response) => {
  try {
    await pool.query('SELECT 1');
    response.status(200).json({ status: 'ok', service: 'notification-service' });
  } catch (error) {
    logger.error({ err: error }, 'Notification health check failed');
    response.status(503).json({ status: 'unavailable', service: 'notification-service' });
  }
});

const server = http.createServer(app);
const port = Number(process.env.PORT ?? 3003);
server.listen(port, '0.0.0.0', () => logger.info({ port }, 'Notification Service started'));
const stopConsumer = startNotificationConsumer();

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'Shutting down Notification Service');
  stopConsumer();
  server.close(async (error) => {
    if (error) {
      logger.error({ err: error }, 'Notification HTTP shutdown failed');
      process.exitCode = 1;
    }
    try {
      await pool.end();
    } catch (poolError) {
      logger.error({ err: poolError }, 'Notification database shutdown failed');
      process.exitCode = 1;
    }
  });
  setTimeout(() => {
    logger.error('Notification Service shutdown timed out');
    process.exit(1);
  }, 10_000).unref();
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
