import { randomBytes, createHash } from 'node:crypto';
import pino from 'pino';
import { pool } from '../database/pool';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });

async function main(): Promise<void> {
  const name = process.argv[2]?.trim();
  if (!name) {
    throw new Error('Usage: npm run tenant:create -- "Store name"');
  }

  const apiKey = `of_live_${randomBytes(32).toString('base64url')}`;
  const apiKeyHash = createHash('sha256').update(apiKey).digest();
  const prefix = apiKey.slice(0, 12);

  const result = await pool.query<{ id: string }>(
    `INSERT INTO tenants (name, api_key_prefix, api_key_hash)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [name, prefix, apiKeyHash],
  );
  const tenant = result.rows[0];
  if (!tenant) {
    throw new Error('Tenant could not be created');
  }

  process.stdout.write(`Tenant ID: ${tenant.id}\nAPI key (shown once): ${apiKey}\n`);
}

main()
  .catch((error: unknown) => {
    logger.error({ err: error }, 'Tenant creation failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
