import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { pool } from '../database/pool';

declare global {
  namespace Express {
    interface Request {
      tenantId?: string;
    }
  }
}

export const tenantAuth: RequestHandler = async (request, response, next) => {
  const apiKey = request.header('x-api-key');

  if (!apiKey || apiKey.length > 256) {
    response.status(401).json({ error: 'A valid X-API-Key header is required' });
    return;
  }

  try {
    const apiKeyHash = createHash('sha256').update(apiKey).digest();
    const result = await pool.query<{ id: string }>(
      `SELECT id
       FROM tenants
       WHERE api_key_hash = $1 AND is_active = TRUE`,
      [apiKeyHash],
    );

    if (result.rowCount !== 1) {
      response.status(401).json({ error: 'Invalid tenant API key' });
      return;
    }

    const tenant = result.rows[0];
    if (!tenant) {
      response.status(401).json({ error: 'Invalid tenant API key' });
      return;
    }

    request.tenantId = tenant.id;
    next();
  } catch (error) {
    next(error);
  }
};