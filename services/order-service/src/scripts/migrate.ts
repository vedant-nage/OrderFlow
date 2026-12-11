import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';
import { pool } from '../database/pool';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });

async function findMigrationsDirectory(): Promise<string> {
  const candidates = [
    process.env.MIGRATIONS_DIR,
    path.resolve(process.cwd(), 'migrations'),
    path.resolve(process.cwd(), '../../database/migrations'),
    path.resolve(__dirname, '../../../database/migrations'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      await readdir(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }

  throw new Error('Could not locate database/migrations directory');
}

async function main(): Promise<void> {
  const migrationsDirectory = await findMigrationsDirectory();
  const client = await pool.connect();
  let migrationLockAcquired = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', ['orderflow_schema_migrations']);
    migrationLockAcquired = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        migration_name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const initialSchemaExists = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('public.tenants') IS NOT NULL AS exists`,
    );
    const initialMigration = '001_initial_schema.sql';
    if (initialSchemaExists.rows[0]?.exists) {
      await client.query(
        `INSERT INTO schema_migrations (migration_name)
         VALUES ($1) ON CONFLICT (migration_name) DO NOTHING`,
        [initialMigration],
      );
    }

    const migrationNames = (await readdir(migrationsDirectory))
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort();
    for (const migrationName of migrationNames) {
      const alreadyApplied = await client.query(
        'SELECT 1 FROM schema_migrations WHERE migration_name = $1',
        [migrationName],
      );
      if (alreadyApplied.rowCount) {
        continue;
      }

      const sql = await readFile(path.join(migrationsDirectory, migrationName), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (migration_name) VALUES ($1)',
          [migrationName],
        );
        await client.query('COMMIT');
        logger.info({ migrationName }, 'Database migration applied');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    try {
      if (migrationLockAcquired) {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', ['orderflow_schema_migrations']);
      }
    } finally {
      client.release();
    }
  }
}

main()
  .catch((error: unknown) => {
    logger.error({ err: error }, 'Database migration failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
