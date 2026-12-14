import express from 'express';
import pinoHttp from 'pino-http';
import { errorHandler } from './middleware/error-handler';
import { metricsRegistry, requestMetrics } from './middleware/metrics';
import swaggerUi from 'swagger-ui-express';
import { openApiDocument } from './openapi';
import { randomUUID } from 'node:crypto';
import adminRouter from './routes/admin.routes';
import healthRouter from './routes/health.routes';
import orderRouter from './routes/order.routes';
import productRouter from './routes/product.routes';

export function createApp() {
  const app = express();
  const allowedOrigins = new Set(
    (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );

  app.disable('x-powered-by');
  app.use((request, response, next) => {
    const origin = request.header('origin');
    if (origin && !allowedOrigins.has(origin)) {
      response.status(403).json({ error: 'Origin is not allowed' });
      return;
    }
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Idempotency-Key');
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
        return { id: request.id, method: request.method, url: request.url?.split('?', 1)[0] };
      },
    },
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use(requestMetrics);
  app.use('/health', healthRouter);
  app.use('/admin', adminRouter);
  app.get('/openapi.json', (_request, response) => response.json(openApiDocument));
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openApiDocument));
  app.get('/metrics', async (_request, response, next) => {
    try {
      response.setHeader('Content-Type', metricsRegistry.contentType);
      response.end(await metricsRegistry.metrics());
    } catch (error) {
      next(error);
    }
  });
  app.use('/orders', orderRouter);
  app.use('/products', productRouter);
  app.use(errorHandler);

  return app;
}
