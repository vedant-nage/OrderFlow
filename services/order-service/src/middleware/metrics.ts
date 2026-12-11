import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { RequestHandler } from 'express';

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });

const httpRequests = new Counter({
  name: 'orderflow_http_requests_total',
  help: 'Total HTTP requests handled by OrderFlow services',
  labelNames: ['method', 'route', 'status_code'],
  registers: [metricsRegistry],
});

const httpDuration = new Histogram({
  name: 'orderflow_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

export const ordersCreatedTotal = new Counter({
  name: 'orderflow_orders_created_total',
  help: 'Number of new orders committed by the Order Service',
  registers: [metricsRegistry],
});

export const requestMetrics: RequestHandler = (request, response, next) => {
  const end = httpDuration.startTimer();
  response.once('finish', () => {
    const labels = {
      method: request.method,
      route: request.route?.path
        ? `${request.baseUrl}${request.route.path}`
        : request.path === '/health' || request.path === '/metrics'
          ? request.path
          : 'unmatched',
      status_code: String(response.statusCode),
    };
    httpRequests.inc(labels);
    end(labels);
  });
  next();
};
