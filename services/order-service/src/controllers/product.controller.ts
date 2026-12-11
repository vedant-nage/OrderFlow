import type { Request, Response } from 'express';
import { pool } from '../database/pool';
import { AppError } from '../errors/app-error';

function tenantIdFrom(request: Request): string {
  if (!request.tenantId) {
    throw new AppError(401, 'Tenant authentication required', 'TENANT_AUTH_REQUIRED');
  }
  return request.tenantId;
}

export async function listProducts(request: Request, response: Response): Promise<void> {
  const result = await pool.query(
    `SELECT id, sku, name, description, price_cents, currency, stock, version
     FROM products
     WHERE tenant_id = $1
     ORDER BY created_at DESC, id`,
    [tenantIdFrom(request)],
  );
  response.status(200).json({
    products: result.rows.map((product) => ({
      id: product.id,
      sku: product.sku,
      name: product.name,
      description: product.description,
      priceCents: Number(product.price_cents),
      currency: product.currency,
      stock: product.stock,
      version: product.version,
    })),
  });
}

export async function createProduct(request: Request, response: Response): Promise<void> {
  const tenantId = tenantIdFrom(request);
  const body: unknown = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be an object', 'INVALID_REQUEST');
  }

  const product = body as {
    sku?: unknown;
    name?: unknown;
    description?: unknown;
    priceCents?: unknown;
    currency?: unknown;
    stock?: unknown;
  };
  if (typeof product.sku !== 'string' || product.sku.trim().length === 0 || product.sku.length > 128) {
    throw new AppError(400, 'sku must be a non-empty string of at most 128 characters', 'INVALID_SKU');
  }
  if (typeof product.name !== 'string' || product.name.trim().length === 0 || product.name.length > 255) {
    throw new AppError(400, 'name must be a non-empty string of at most 255 characters', 'INVALID_NAME');
  }
  if (
    typeof product.priceCents !== 'number' ||
    !Number.isSafeInteger(product.priceCents) ||
    product.priceCents < 0
  ) {
    throw new AppError(400, 'priceCents must be a non-negative safe integer', 'INVALID_PRICE');
  }
  if (
    typeof product.stock !== 'number' ||
    !Number.isSafeInteger(product.stock) ||
    product.stock < 0 ||
    product.stock > 2_147_483_647
  ) {
    throw new AppError(400, 'stock must be a non-negative integer', 'INVALID_STOCK');
  }
  const currency = product.currency ?? 'INR';
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new AppError(400, 'currency must be a three-letter uppercase code', 'INVALID_CURRENCY');
  }
  if (product.description !== undefined && typeof product.description !== 'string') {
    throw new AppError(400, 'description must be a string', 'INVALID_DESCRIPTION');
  }

  try {
    const result = await pool.query(
      `INSERT INTO products
         (tenant_id, sku, name, description, price_cents, currency, stock)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, sku, name, description, price_cents, currency, stock, version`,
      [
        tenantId,
        product.sku.trim(),
        product.name.trim(),
        product.description ?? null,
        product.priceCents,
        currency,
        product.stock,
      ],
    );
    const created = result.rows[0];
    response.status(201).json({
      id: created.id,
      sku: created.sku,
      name: created.name,
      description: created.description,
      priceCents: Number(created.price_cents),
      currency: created.currency,
      stock: created.stock,
      version: created.version,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(409, 'A product with this SKU already exists', 'DUPLICATE_SKU');
    }
    throw error;
  }
}

export async function updateStock(request: Request, response: Response): Promise<void> {
  const tenantId = tenantIdFrom(request);
  const id = request.params.id;
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
  ) {
    throw new AppError(400, 'Product ID must be a valid UUID', 'INVALID_PRODUCT_ID');
  }
  const body: unknown = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be an object', 'INVALID_REQUEST');
  }
  const stock = (body as { stock?: unknown }).stock;
  if (typeof stock !== 'number' || !Number.isSafeInteger(stock) || stock < 0 || stock > 2_147_483_647) {
    throw new AppError(400, 'stock must be a non-negative integer', 'INVALID_STOCK');
  }

  const result = await pool.query(
    `UPDATE products
     SET stock = $1, version = version + 1, updated_at = NOW()
     WHERE tenant_id = $2 AND id = $3
     RETURNING id, stock, version`,
    [stock, tenantId, id],
  );
  if (result.rowCount !== 1) {
    throw new AppError(404, 'Product not found', 'PRODUCT_NOT_FOUND');
  }
  response.status(200).json(result.rows[0]);
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return false;
  }
  return error.code === '23505';
}