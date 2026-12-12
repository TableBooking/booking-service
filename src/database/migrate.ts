import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { databaseConnection } from './connection';

export async function migrate(pool: Pool, directory = join(__dirname, '../../migrations'), schema?: string): Promise<void> {
  if (schema && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid DB_SCHEMA');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(82400341)');
    if (schema) {
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
    }
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const files = (await readdir(directory)).filter(name => /^\d+.*\.sql$/.test(name)).sort();
    for (const name of files) {
      const sql = await readFile(join(directory, name), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const old = await client.query<{ checksum: string }>('SELECT checksum FROM schema_migrations WHERE name=$1', [name]);
      if (old.rows.length) {
        if (old.rows[0].checksum !== checksum) throw new Error(`Applied migration changed: ${name}`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)', [name, checksum]);
        await client.query('COMMIT');
        console.info(`Applied migration ${name}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(82400341)').catch(() => undefined);
    client.release();
  }
}

if (require.main === module) {
  const connection = databaseConnection();
  const pool = new Pool({ connectionString: connection.url, connectionTimeoutMillis: 10000 });
  migrate(pool, undefined, connection.schema).catch(() => {
    console.error('Database migration failed; verify database connectivity and migration history');
    process.exitCode = 1;
  }).finally(() => pool.end());
}
