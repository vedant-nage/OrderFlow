import http from 'node:http';
import pino from 'pino';
import { createApp } from './app';
import { pool } from './database/pool';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const port = Number(process.env.PORT ?? 3001);
const server = http.createServer(createApp());

server.listen(port, '0.0.0.0', () => {
  logger.info({ port }, 'Order Service started');
});

function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down Order Service');
  server.close((error) => {
    if (error) {
      logger.error({ error }, 'HTTP server shutdown failed');
      process.exit(1);
    }
    void pool.end().then(() => process.exit(0)).catch((poolError: unknown) => {
      logger.error({ err: poolError }, 'PostgreSQL pool shutdown failed');
      process.exit(1);
    });
  });

  setTimeout(() => {
    logger.error('Graceful shutdown timed out');
    process.exit(1);
  }, 10_000).unref();
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
