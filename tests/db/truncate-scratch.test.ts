import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, type Pool } from './helpers.js';

/**
 * TRUNCATE tests live in a dedicated scratch database — never in the shared
 * parallel database. TRUNCATE takes an ACCESS EXCLUSIVE lock before the
 * BEFORE TRUNCATE trigger fires, so running it here would stall every other
 * parallel test file; and if the guard ever broke, CASCADE would wipe
 * everyone else's rows. In the scratch DB the worst case wipes only rows
 * this file created, and the database is dropped in afterAll regardless.
 */

const TABLES = ['auctions', 'settlements', 'invoices'] as const;

let mainPool: Pool;
let scratchPool: Pool | undefined;
let scratchDb = '';
let scratchCreated = false;

function connectionStringForDb(dbName: string): string {
  const base =
    process.env.DATABASE_URL ??
    'postgresql://moneyflow:moneyflow_local_only@localhost:5433/moneyflow';
  const url = new URL(base);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function applyAllMigrations(pool: Pool): Promise<void> {
  const dir = join(process.cwd(), 'migrations');
  const files = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const client = await pool.connect();
  try {
    for (const file of files) {
      const sql = await readFile(join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  mainPool = createPool();
  scratchDb = `harness_scratch_${randomUUID().replaceAll('-', '')}`;
  if (!/^harness_scratch_[0-9a-f]{32}$/.test(scratchDb)) {
    throw new Error(`invalid scratch database name: ${scratchDb}`);
  }
  await mainPool.query(`CREATE DATABASE "${scratchDb}"`);
  scratchCreated = true;
  scratchPool = createPool(connectionStringForDb(scratchDb));
  await applyAllMigrations(scratchPool);
});

afterAll(async () => {
  await scratchPool?.end().catch(() => undefined);
  if (scratchCreated) {
    await mainPool.query(`DROP DATABASE IF EXISTS "${scratchDb}"`).catch(() => undefined);
  }
  await mainPool?.end().catch(() => undefined);
});

describe('TRUNCATE blocked in the scratch database (migration 003)', () => {
  it.each(TABLES)('blocks TRUNCATE %s CASCADE without the privileged setting', async (table) => {
    await expect(scratchPool!.query(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(
      new RegExp(`TRUNCATE on ${table} is blocked`),
    );
    // The table itself still exists and is queryable afterwards.
    const result = await scratchPool!.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table}`,
    );
    expect(result.rows[0]!.n).toBe(0);
  });
});
