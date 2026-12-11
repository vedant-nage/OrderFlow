import http from 'k6/http';
import { check, fail } from 'k6';

// Destructive test: requires a dedicated product with exactly VUS * ITERATIONS_PER_VU * QUANTITY stock.
// It consumes all of that stock; reset the fixture before running it again.
const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const API_KEY = __ENV.API_KEY;
const PRODUCT_ID = __ENV.PRODUCT_ID;
const QUANTITY = Number(__ENV.QUANTITY || 1);
const VUS = Number(__ENV.VUS || 10);
const ITERATIONS_PER_VU = Number(__ENV.ITERATIONS_PER_VU || 1);
const MAX_DURATION = __ENV.MAX_DURATION || '2m';
const P95_LIMIT_MS = Number(__ENV.P95_LIMIT_MS || 2000);
const RUN_ID = __ENV.RUN_ID || `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
const EXPECTED_INITIAL_STOCK = VUS * ITERATIONS_PER_VU * QUANTITY;

if (!API_KEY || !PRODUCT_ID) {
  fail('Set API_KEY and PRODUCT_ID to use a tenant key and an existing product.');
}
if (
  !Number.isSafeInteger(QUANTITY) ||
  QUANTITY < 1 ||
  !Number.isSafeInteger(VUS) ||
  VUS < 1 ||
  !Number.isSafeInteger(ITERATIONS_PER_VU) ||
  ITERATIONS_PER_VU < 1
) {
  fail('QUANTITY, VUS, and ITERATIONS_PER_VU must be positive integers.');
}

export const options = {
  scenarios: {
    stock_contention: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: ITERATIONS_PER_VU,
      maxDuration: MAX_DURATION,
    },
  },
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate==0'],
    http_req_duration: [`p(95)<${P95_LIMIT_MS}`],
  },
};

function requestHeaders() {
  return {
    'Content-Type': 'application/json',
    'X-API-Key': API_KEY,
  };
}

function getProduct(response) {
  try {
    const body = response.json();
    return body.products?.find((product) => product.id === PRODUCT_ID);
  } catch {
    return undefined;
  }
}

export function setup() {
  const response = http.get(`${BASE_URL}/products`, {
    headers: requestHeaders(),
    tags: { name: 'GET /products (stock test setup)' },
  });
  const product = getProduct(response);
  if (
    response.status !== 200 ||
    !product ||
    product.stock !== EXPECTED_INITIAL_STOCK
  ) {
    fail(
      `Isolated fixture required: product stock must equal ${EXPECTED_INITIAL_STOCK} ` +
        `(${VUS} VUs x ${ITERATIONS_PER_VU} iterations x quantity ${QUANTITY}).`,
    );
  }

  return { productId: product.id };
}

export default function () {
  const payload = JSON.stringify({
    userId: `k6-stock-user-${__VU}`,
    items: [{ productId: PRODUCT_ID, quantity: QUANTITY }],
  });
  const response = http.post(`${BASE_URL}/orders`, payload, {
    headers: {
      ...requestHeaders(),
      'Idempotency-Key': `k6-stock-${RUN_ID}-${__VU}-${__ITER}`,
    },
    tags: { name: 'POST /orders (stock contention)' },
  });

  let body = {};
  try {
    body = response.json();
  } catch {
    // Leave an empty body so the checks identify invalid responses.
  }
  check(response, {
    'concurrent order is created': (res) =>
      res.status === 201 && typeof body.id === 'string',
    'order is not an idempotency replay': (res) =>
      res.headers['Idempotency-Replayed'] === 'false',
  });
}

export function teardown(data) {
  const response = http.get(`${BASE_URL}/products`, {
    headers: requestHeaders(),
    tags: { name: 'GET /products (stock test verification)' },
  });
  const product = getProduct(response);

  check(response, {
    'stock verification succeeds': (res) => res.status === 200,
    'all reservations leave stock at zero': () =>
      product?.id === data.productId && product.stock === 0,
    'stock never goes below zero': () =>
      product?.id === data.productId && product.stock >= 0,
  });
}
