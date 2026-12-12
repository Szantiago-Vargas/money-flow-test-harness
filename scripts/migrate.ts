import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { createPool } from '../src/db/pool.js';

/**
 * Tiny migration runner (no ORM, no migration framework):
 * - Migrations are numbered `.sql` files in migrations/, applied in order.
 * - Each migration runs in its OWN transaction.
 * - A tracking table (`schema_migrations`) stores a SHA-256 checksum per file.
 * - If an already-applied file was modified, the checksum mismatch fails loudly.
 * - Re-running `db:migrate` when everything is applied is a no-op (idempotent).
 */

const MIGRATIONS_DIR = join(process.cwd(), 'migrations');

function checksumOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

async function listMigrationFiles(): Promise<string[]> {
  const entries = await readdir(MIGRATIONS_DIR);
  return entries.filter((name) => name.endsWith('.sql')).sort();
}

async function applyMigration(client: PoolClient, filename: string): Promise<void> {
  const sql = await readFile(join(MIGRATIONS_DIR, filename), 'utf8');
  const checksum = checksumOf(sql);

  const applied = await client.query<{ checksum: string }>(
    'SELECT checksum FROM schema_migrations WHERE filename = $1',
    [filename],
  );

  const existing = applied.rows[0];
  if (existing) {
    if (existing.checksum !== checksum) {
      throw new Error(
        `Migration ${filename} was already applied but its checksum changed ` +
          `(stored: ${existing.checksum}, current: ${checksum}). ` +
          'Applied migrations are immutable: add a new migration instead.',
      );
    }
    console.log(`skip  ${filename} (already applied, checksum ok)`);
    return;
  }

  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [
      filename,
      checksum,
    ]);
    await client.query('COMMIT');
    console.log(`apply ${filename}`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main(): Promise<void> {
  const pool = createPool();
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    for (const filename of await listMigrationFiles()) {
      await applyMigration(client, filename);
    }
    console.log('db:migrate done');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
