import http from 'k6/http';
import { check, fail } from 'k6';

// Uses a real tenant product and creates one order per iteration, consuming stock.
const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const API_KEY = __ENV.API_KEY;
const PRODUCT_ID = __ENV.PRODUCT_ID;
const QUANTITY = Number(__ENV.QUANTITY || 1);
const VUS = Number(__ENV.VUS || 1);
const DURATION = __ENV.DURATION || '30s';
const P95_LIMIT_MS = Number(__ENV.P95_LIMIT_MS || 1500);
const ERROR_RATE_LIMIT = Number(__ENV.ERROR_RATE_LIMIT || 0.01);
const KEY_PREFIX = __ENV.IDEMPOTENCY_PREFIX || 'k6-order-flow';
const RUN_ID = __ENV.RUN_ID || `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;

if (!API_KEY || !PRODUCT_ID) {
  fail('Set API_KEY and PRODUCT_ID to use a tenant key and an existing product.');
}
if (!Number.isSafeInteger(QUANTITY) || QUANTITY < 1) {
  fail('QUANTITY must be a positive integer.');
}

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
  const headers = {
    'Content-Type': 'application/json',
    'X-API-Key': API_KEY,
  };
  const idempotencyKey = `${KEY_PREFIX}-${RUN_ID}-${__VU}-${__ITER}`;
  const payload = JSON.stringify({
    userId: `k6-user-${__VU}`,
    items: [{ productId: PRODUCT_ID, quantity: QUANTITY }],
  });

  const created = http.post(`${BASE_URL}/orders`, payload, {
    headers: { ...headers, 'Idempotency-Key': idempotencyKey },
    tags: { name: 'POST /orders' },
  });
  let createdBody = {};
  try {
    createdBody = created.json();
  } catch {
    // Leave an empty body so the checks identify invalid responses.
  }

  const createdOk = check(created, {
    'order creation returns 201': (res) => res.status === 201,
    'order creation is not a replay': (res) => res.headers['Idempotency-Replayed'] === 'false',
    'order creation returns an id': () => typeof createdBody.id === 'string',
  });
  if (!createdOk || typeof createdBody.id !== 'string') {
    return;
  }

  const replay = http.post(`${BASE_URL}/orders`, payload, {
    headers: { ...headers, 'Idempotency-Key': idempotencyKey },
    tags: { name: 'POST /orders (idempotent replay)' },
  });
  let replayBody = {};
  try {
    replayBody = replay.json();
  } catch {
    // Leave an empty body so the checks identify invalid responses.
  }

  check(replay, {
    'idempotent replay returns 201': (res) => res.status === 201,
    'replay is marked as replayed': (res) => res.headers['Idempotency-Replayed'] === 'true',
    'replay returns the original order': () => replayBody.id === createdBody.id,
  });

  const detail = http.get(`${BASE_URL}/orders/${createdBody.id}`, {
    headers,
    tags: { name: 'GET /orders/:id' },
  });
  let detailBody = {};
  try {
    detailBody = detail.json();
  } catch {
    // Leave an empty body so the checks identify invalid responses.
  }

  check(detail, {
    'order detail returns 200': (res) => res.status === 200,
    'order detail matches created order': () => detailBody.id === createdBody.id,
  });
}
