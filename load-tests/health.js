import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const VUS = Number(__ENV.VUS || 1);
const DURATION = __ENV.DURATION || '30s';
const P95_LIMIT_MS = Number(__ENV.P95_LIMIT_MS || 1000);
const ERROR_RATE_LIMIT = Number(__ENV.ERROR_RATE_LIMIT || 0.01);

export const options = {
  vus: VUS,
  duration: DURATION,
  thresholds: {
    checks: ['rate>0.99'],
    http_req_failed: [`rate<${ERROR_RATE_LIMIT}`],
    http_req_duration: [`p(95)<${P95_LIMIT_MS}`],
  },
};

export default function () {
  const response = http.get(`${BASE_URL}/health`, {
    tags: { name: 'GET /health' },
  });

  let body = {};
  try {
    body = response.json();
  } catch {
    // The checks below report non-JSON responses without aborting the run.
  }

  check(response, {
    'health returns 200': (res) => res.status === 200,
    'health reports service ready': () =>
      body.status === 'ok' && body.service === 'order-service',
  });
}
