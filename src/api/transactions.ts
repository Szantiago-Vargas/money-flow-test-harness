import type { Pool, PoolClient } from 'pg';

/**
 * Run `fn` in a short transaction on one pooled client.
 * Isolation is the PostgreSQL default, READ COMMITTED — deliberately never
 * REPEATABLE READ or SERIALIZABLE here: the payment flow relies on fresh
 * committed snapshots after waiting on locks/unique indexes (see
 * docs/api-contract.md). Any throw rolls the whole transaction back, which
 * is also what prevents failed payments from burning an idempotency key.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
