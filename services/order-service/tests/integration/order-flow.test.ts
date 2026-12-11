import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { pool } from '../../src/database/pool';

const enabled = Boolean(process.env.DATABASE_URL);
const suite = describe.skipIf(!enabled);

suite('order API integration', () => {
  let server: http.Server;
  let baseUrl: string;
  let tenantId: string;
  let otherTenantId: string;
  let tenantApiKey: string;
  let otherTenantApiKey: string;

  beforeAll(async () => {
    tenantId = randomUUID();
    otherTenantId = randomUUID();
    tenantApiKey = `test_${randomUUID()}`;
    otherTenantApiKey = `test_${randomUUID()}`;

    await pool.query(
      `INSERT INTO tenants (id, name, api_key_prefix, api_key_hash)
       VALUES ($1, 'Order API test tenant', $2, $3),
              ($4, 'Other API test tenant', $5, $6)`,
      [
        tenantId,
        tenantApiKey.slice(0, 12),
        createHash('sha256').update(tenantApiKey).digest(),
        otherTenantId,
        otherTenantApiKey.slice(0, 12),
        createHash('sha256').update(otherTenantApiKey).digest(),
      ],
    );

    server = http.createServer(createApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    if (tenantId) {
      await pool.query('DELETE FROM orders WHERE tenant_id = ANY($1::uuid[])', [[tenantId, otherTenantId]]);
      await pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [[tenantId, otherTenantId]]);
    }
    await pool.end();
  });

  async function createProduct(stock: number, sku: string): Promise<string> {
    const response = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': tenantApiKey,
      },
      body: JSON.stringify({ sku, name: sku, priceCents: 1500, stock }),
    });
    expect(response.status).toBe(201);
    const body = await response.json() as { id: string };
    return body.id;
  }

  async function submitOrder(productId: string, key: string, quantity = 1): Promise<Response> {
    return fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': tenantApiKey,
        'idempotency-key': key,
      },
      body: JSON.stringify({
        userId: 'customer-1',
        items: [{ productId, quantity }],
      }),
    });
  }

  it('does not oversell when concurrent requests exceed available stock', async () => {
    const productId = await createProduct(5, `limited-${randomUUID()}`);
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        submitOrder(productId, `concurrent-${randomUUID()}-${index}`),
      ),
    );

    expect(responses.filter((response) => response.status === 201)).toHaveLength(5);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(15);

    const stock = await pool.query<{ stock: number }>(
      'SELECT stock FROM products WHERE tenant_id = $1 AND id = $2',
      [tenantId, productId],
    );
    expect(stock.rows[0].stock).toBe(0);
  }, 20_000);

  it('replays concurrent retries of one idempotency key without a second order or stock deduction', async () => {
    const productId = await createProduct(8, `idempotent-${randomUUID()}`);
    const idempotencyKey = `retry-${randomUUID()}`;
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => submitOrder(productId, idempotencyKey)),
    );

    expect(responses.every((response) => response.status === 201)).toBe(true);
    const orderIds = await Promise.all(
      responses.map(async (response) => (await response.json() as { id: string }).id),
    );
    expect(new Set(orderIds).size).toBe(1);

    const counts = await pool.query<{ order_count: string; stock: number }>(
      `SELECT COUNT(DISTINCT o.id)::text AS order_count, p.stock
       FROM products p
       LEFT JOIN order_items oi ON oi.tenant_id = p.tenant_id AND oi.product_id = p.id
       LEFT JOIN orders o ON o.tenant_id = oi.tenant_id AND o.id = oi.order_id
       WHERE p.tenant_id = $1 AND p.id = $2
       GROUP BY p.stock`,
      [tenantId, productId],
    );
    expect(counts.rows[0].order_count).toBe('1');
    expect(counts.rows[0].stock).toBe(7);
    const outbox = await pool.query<{ event_count: string }>(
      `SELECT COUNT(*)::text AS event_count
       FROM outbox_events WHERE tenant_id = $1 AND aggregate_id = $2
         AND event_type = 'ORDER_CREATED'`,
      [tenantId, orderIds[0]],
    );
    expect(outbox.rows[0].event_count).toBe('1');
  }, 20_000);

  it('rejects reusing a key with a different request and isolates tenant data', async () => {
    const productId = await createProduct(4, `isolated-${randomUUID()}`);
    const key = `mismatch-${randomUUID()}`;
    const first = await submitOrder(productId, key);
    const order = await first.json() as { id: string };
    const mismatched = await submitOrder(productId, key, 2);
    expect(mismatched.status).toBe(409);

    const crossTenantRead = await fetch(`${baseUrl}/orders/${order.id}`, {
      headers: { 'x-api-key': otherTenantApiKey },
    });
    expect(crossTenantRead.status).toBe(404);
  });

  it('requires tenant authentication and idempotency keys', async () => {
    const noKey = await fetch(`${baseUrl}/products`);
    expect(noKey.status).toBe(401);

    const productId = await createProduct(1, `header-${randomUUID()}`);
    const missingIdempotency = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': tenantApiKey,
      },
      body: JSON.stringify({ userId: 'customer-1', items: [{ productId, quantity: 1 }] }),
    });
    expect(missingIdempotency.status).toBe(400);
  });
});
