import type { Request, Response } from 'express';
import { pool } from '../database/pool';
import { AppError } from '../errors/app-error';
import { ordersCreatedTotal } from '../middleware/metrics';
import { createOrder, getOrder } from '../services/order.service';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function tenantIdFrom(request: Request): string {
  if (!request.tenantId) {
    throw new AppError(401, 'Tenant authentication required', 'TENANT_AUTH_REQUIRED');
  }
  return request.tenantId;
}

export async function postOrder(request: Request, response: Response): Promise<void> {
  const tenantId = tenantIdFrom(request);
  const idempotencyKey = request.header('idempotency-key');
  const body: unknown = request.body;

  if (!idempotencyKey || idempotencyKey.length > 255) {
    throw new AppError(400, 'A valid Idempotency-Key header is required', 'INVALID_IDEMPOTENCY_KEY');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be an object', 'INVALID_REQUEST');
  }

  const input = body as { userId?: unknown; customerEmail?: unknown; items?: unknown };
  if (typeof input.userId !== 'string' || input.userId.trim().length === 0 || input.userId.length > 255) {
    throw new AppError(400, 'userId must be a non-empty string of at most 255 characters', 'INVALID_USER_ID');
  }
  if (
    input.customerEmail !== undefined &&
    (typeof input.customerEmail !== 'string' ||
      input.customerEmail.length > 320 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail))
  ) {
    throw new AppError(400, 'customerEmail must be a valid email address', 'INVALID_CUSTOMER_EMAIL');
  }
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 100) {
    throw new AppError(400, 'items must contain between 1 and 100 entries', 'INVALID_ITEMS');
  }

  const items: Array<{ productId: string; quantity: number }> = [];
  for (const candidate of input.items) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new AppError(400, 'Each item must be an object', 'INVALID_ITEM');
    }
    const item = candidate as { productId?: unknown; quantity?: unknown };
    if (typeof item.productId !== 'string' || !UUID_PATTERN.test(item.productId)) {
      throw new AppError(400, 'Each item must have a valid productId', 'INVALID_PRODUCT_ID');
    }
    if (
      typeof item.quantity !== 'number' ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 1_000_000
    ) {
      throw new AppError(400, 'Each item quantity must be a positive integer', 'INVALID_QUANTITY');
    }
    items.push({ productId: item.productId.toLowerCase(), quantity: item.quantity });
  }

  const result = await createOrder({
    tenantId,
    userId: input.userId.trim(),
    customerEmail: typeof input.customerEmail === 'string' ? input.customerEmail.trim() : undefined,
    items,
    idempotencyKey,
  });
  if (!result.replayed) {
    ordersCreatedTotal.inc();
  }
  response.setHeader('Idempotency-Replayed', String(result.replayed));
  response.status(result.statusCode).json(result.body);
}

export async function getOrderById(request: Request, response: Response): Promise<void> {
  const tenantId = tenantIdFrom(request);
  const orderId = request.params.id;
  if (typeof orderId !== 'string' || !UUID_PATTERN.test(orderId)) {
    throw new AppError(400, 'Order ID must be a valid UUID', 'INVALID_ORDER_ID');
  }
  response.status(200).json(await getOrder(tenantId, orderId));
}

export async function listOrders(request: Request, response: Response): Promise<void> {
  const tenantId = tenantIdFrom(request);
  const limitValue = Number(request.query.limit ?? 50);
  const offsetValue = Number(request.query.offset ?? 0);
  if (
    !Number.isInteger(limitValue) || limitValue < 1 || limitValue > 100 ||
    !Number.isInteger(offsetValue) || offsetValue < 0
  ) {
    throw new AppError(400, 'limit must be 1-100 and offset must be non-negative', 'INVALID_PAGINATION');
  }

  const result = await pool.query(
    `SELECT id, user_id, status, currency, total_cents, expires_at, created_at
     FROM orders
     WHERE tenant_id = $1
     ORDER BY created_at DESC
     LIMIT $2 OFFSET $3`,
    [tenantId, limitValue, offsetValue],
  );
  response.status(200).json({
    orders: result.rows.map((order) => ({
      id: order.id,
      userId: order.user_id,
      status: order.status,
      currency: order.currency,
      totalCents: Number(order.total_cents),
      expiresAt: order.expires_at,
      createdAt: order.created_at,
    })),
    limit: limitValue,
    offset: offsetValue,
  });
}