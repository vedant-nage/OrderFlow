import { pool } from '../database/pool';
import { AppError } from '../errors/app-error';
import { hashOrderRequest, normalizeItems, type RequestedItem } from './idempotency.service';

const IDEMPOTENCY_TTL_DAYS = 7;
const PENDING_ORDER_MINUTES = 15;
const MAX_SAFE_AMOUNT = BigInt(Number.MAX_SAFE_INTEGER);

interface CreateOrderInput {
  tenantId: string;
  userId: string;
  customerEmail?: string;
  items: RequestedItem[];
  idempotencyKey: string;
}

interface OrderResponse {
  id: string;
  status: string;
  currency: string;
  subtotalCents: number;
  totalCents: number;
  expiresAt: string;
  items: Array<{
    productId: string;
    sku: string;
    name: string;
    quantity: number;
    unitPriceCents: number;
    lineTotalCents: number;
  }>;
}

interface ProductRow {
  id: string;
  sku: string;
  name: string;
  price_cents: string;
  currency: string;
  stock: number;
}

function toSafeAmount(amount: bigint): number {
  if (amount < 0n || amount > MAX_SAFE_AMOUNT) {
    throw new AppError(422, 'Order amount exceeds the supported range', 'AMOUNT_OUT_OF_RANGE');
  }
  return Number(amount);
}

export async function createOrder(input: CreateOrderInput): Promise<{
  statusCode: number;
  body: OrderResponse;
  replayed: boolean;
}> {
  const items = normalizeItems(input.items);
  const requestHash = hashOrderRequest(input.userId, items, input.customerEmail);
  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const claimed = await client.query<{ id: string }>(
      `INSERT INTO idempotency_keys
         (tenant_id, idempotency_key, request_hash, expires_at)
       VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 day'))
       ON CONFLICT (tenant_id, idempotency_key) DO UPDATE
       SET request_hash = EXCLUDED.request_hash,
           status = 'PROCESSING',
           response_status = NULL,
           response_body = NULL,
           resource_id = NULL,
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()
       WHERE idempotency_keys.expires_at <= NOW()
       RETURNING id`,
      [input.tenantId, input.idempotencyKey, requestHash, IDEMPOTENCY_TTL_DAYS],
    );

    if (claimed.rowCount === 0) {
      const existing = await client.query<{
        request_hash: Buffer;
        status: 'PROCESSING' | 'COMPLETED';
        response_status: number | null;
        response_body: OrderResponse | null;
      }>(
        `SELECT request_hash, status, response_status, response_body
         FROM idempotency_keys
         WHERE tenant_id = $1 AND idempotency_key = $2
         FOR UPDATE`,
        [input.tenantId, input.idempotencyKey],
      );
      const record = existing.rows[0];

      if (!record) {
        throw new AppError(503, 'Unable to resolve idempotency key', 'IDEMPOTENCY_UNAVAILABLE');
      }

      if (!record.request_hash.equals(requestHash)) {
        throw new AppError(
          409,
          'Idempotency key was already used with a different request',
          'IDEMPOTENCY_KEY_REUSED',
        );
      }

      if (record.status !== 'COMPLETED' || !record.response_body || !record.response_status) {
        throw new AppError(409, 'An identical request is still processing', 'REQUEST_IN_PROGRESS');
      }

      await client.query('COMMIT');
      transactionOpen = false;
      return {
        statusCode: record.response_status,
        body: record.response_body,
        replayed: true,
      };
    }

    const productIds = items.map((item) => item.productId);
    const productResult = await client.query<ProductRow>(
      `SELECT id, sku, name, price_cents, currency, stock
       FROM products
       WHERE tenant_id = $1 AND id = ANY($2::uuid[])
       ORDER BY id
       FOR UPDATE`,
      [input.tenantId, productIds],
    );

    if (productResult.rowCount !== items.length) {
      throw new AppError(404, 'One or more products were not found', 'PRODUCT_NOT_FOUND');
    }

    const products = new Map(productResult.rows.map((product) => [product.id, product]));
    let subtotal = 0n;
    let currency: string | undefined;
    const responseItems: OrderResponse['items'] = [];

    for (const item of items) {
      const product = products.get(item.productId);
      if (!product) {
        throw new AppError(404, 'One or more products were not found', 'PRODUCT_NOT_FOUND');
      }
      if (product.stock < item.quantity) {
        throw new AppError(409, `Insufficient stock for product ${product.sku}`, 'INSUFFICIENT_STOCK');
      }
      if (currency && currency !== product.currency) {
        throw new AppError(422, 'All order items must use the same currency', 'CURRENCY_MISMATCH');
      }
      currency = product.currency;

      const unitPrice = BigInt(product.price_cents);
      const lineTotal = unitPrice * BigInt(item.quantity);
      subtotal += lineTotal;
      responseItems.push({
        productId: product.id,
        sku: product.sku,
        name: product.name,
        quantity: item.quantity,
        unitPriceCents: toSafeAmount(unitPrice),
        lineTotalCents: toSafeAmount(lineTotal),
      });
    }

    const subtotalCents = toSafeAmount(subtotal);
    const orderResult = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO orders
         (tenant_id, user_id, customer_email, status, currency, subtotal_cents, total_cents, expires_at)
       VALUES ($1, $2, $3, 'PENDING', $4, $5, $5, NOW() + ($6 * INTERVAL '1 minute'))
       RETURNING id, expires_at`,
      [
        input.tenantId,
        input.userId,
        input.customerEmail ?? null,
        currency ?? 'INR',
        subtotalCents,
        PENDING_ORDER_MINUTES,
      ],
    );
    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(500, 'Order could not be created', 'ORDER_CREATE_FAILED');
    }

    for (const item of items) {
      const product = products.get(item.productId);
      if (!product) {
        throw new AppError(404, 'One or more products were not found', 'PRODUCT_NOT_FOUND');
      }
      const lineTotal = toSafeAmount(BigInt(product.price_cents) * BigInt(item.quantity));

      await client.query(
        `INSERT INTO order_items
           (tenant_id, order_id, product_id, product_sku, product_name,
            quantity, unit_price_cents, line_total_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          input.tenantId,
          order.id,
          product.id,
          product.sku,
          product.name,
          item.quantity,
          product.price_cents,
          lineTotal,
        ],
      );

      const stockUpdate = await client.query(
        `UPDATE products
         SET stock = stock - $1, version = version + 1, updated_at = NOW()
         WHERE tenant_id = $2 AND id = $3 AND stock >= $1`,
        [item.quantity, input.tenantId, product.id],
      );
      if (stockUpdate.rowCount !== 1) {
        throw new AppError(409, `Insufficient stock for product ${product.sku}`, 'INSUFFICIENT_STOCK');
      }
    }

    const body: OrderResponse = {
      id: order.id,
      status: 'PENDING',
      currency: currency ?? 'INR',
      subtotalCents,
      totalCents: subtotalCents,
      expiresAt: order.expires_at.toISOString(),
      items: responseItems,
    };

    await client.query(
      `UPDATE idempotency_keys
       SET status = 'COMPLETED', response_status = 201, response_body = $3,
           resource_id = $4, updated_at = NOW()
       WHERE tenant_id = $1 AND idempotency_key = $2`,
      [input.tenantId, input.idempotencyKey, JSON.stringify(body), order.id],
    );

    await client.query(
      `INSERT INTO outbox_events
         (tenant_id, event_key, aggregate_type, aggregate_id, event_type, payload)
       VALUES ($1, $2, 'order', $3, 'ORDER_CREATED', $4::jsonb)`,
      [
        input.tenantId,
        `order-created:${order.id}`,
        order.id,
        JSON.stringify({
          orderId: order.id,
          tenantId: input.tenantId,
          userId: input.userId,
          customerEmail: input.customerEmail ?? null,
          currency: currency ?? 'INR',
          amountCents: subtotalCents,
        }),
      ],
    );

    await client.query('COMMIT');
    transactionOpen = false;
    return { statusCode: 201, body, replayed: false };
  } catch (error) {
    if (transactionOpen) {
      await client.query('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function getOrder(tenantId: string, orderId: string): Promise<OrderResponse> {
  const result = await pool.query<{
    id: string;
    status: string;
    currency: string;
    subtotal_cents: string;
    total_cents: string;
    expires_at: Date;
    items: OrderResponse['items'];
  }>(
    `SELECT o.id, o.status, o.currency, o.subtotal_cents, o.total_cents, o.expires_at,
            COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'productId', oi.product_id,
                  'sku', oi.product_sku,
                  'name', oi.product_name,
                  'quantity', oi.quantity,
                  'unitPriceCents', oi.unit_price_cents,
                  'lineTotalCents', oi.line_total_cents
                ) ORDER BY oi.created_at
              ) FILTER (WHERE oi.id IS NOT NULL),
              '[]'::jsonb
            ) AS items
     FROM orders o
     LEFT JOIN order_items oi ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
     WHERE o.tenant_id = $1 AND o.id = $2
     GROUP BY o.id`,
    [tenantId, orderId],
  );
  const order = result.rows[0];

  if (!order) {
    throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
  }

  return {
    id: order.id,
    status: order.status,
    currency: order.currency,
    subtotalCents: Number(order.subtotal_cents),
    totalCents: Number(order.total_cents),
    expiresAt: order.expires_at.toISOString(),
    items: order.items,
  };
}