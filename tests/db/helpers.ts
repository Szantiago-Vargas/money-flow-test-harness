import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '../../src/db/pool.js';

export { createPool };
export type { Pool };

/**
 * Every DB test gets its own test_run_id and cleans up ONLY its own rows,
 * so test files can run in parallel without colliding.
 */
export function makeRunId(prefix = 'run'): string {
  return `${prefix}-${randomUUID()}`;
}

/** Track run ids so a file can clean everything it created in afterAll. */
export class RunRegistry {
  readonly ids = new Set<string>();

  make(prefix = 'run'): string {
    const runId = makeRunId(prefix);
    this.ids.add(runId);
    return runId;
  }

  async cleanAll(pool: Pool): Promise<void> {
    for (const runId of this.ids) {
      await cleanupRun(pool, runId);
    }
    this.ids.clear();
  }
}

/**
 * Delete only the rows of one run, using the test-only privileged-write
 * escape hatch (SET LOCAL inside a transaction). Production code must
 * never set `app.allow_privileged_write`.
 */
export async function cleanupRun(pool: Pool, testRunId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.allow_privileged_write', 'on', true)`);
    await client.query('DELETE FROM settlements WHERE test_run_id = $1', [testRunId]);
    await client.query('DELETE FROM invoices WHERE test_run_id = $1', [testRunId]);
    await client.query('DELETE FROM idempotency_keys WHERE test_run_id = $1', [testRunId]);
    await client.query('DELETE FROM bids WHERE test_run_id = $1', [testRunId]);
    await client.query('DELETE FROM auctions WHERE test_run_id = $1', [testRunId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Run `fn` inside a transaction with the privileged-write escape hatch ON,
 * then roll back. Lets tests prove the hatch works without keeping changes.
 */
export async function withPrivilegedRollback<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.allow_privileged_write', 'on', true)`);
    const result = await fn(client);
    await client.query('ROLLBACK');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export interface AuctionOverrides {
  sellerEmail?: string;
  title?: string;
  feeBps?: number;
  startingPriceCents?: number;
}

export async function insertAuction(
  pool: Pool,
  testRunId: string,
  overrides: AuctionOverrides = {},
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO auctions (test_run_id, seller_email, title, fee_bps, starting_price_cents)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      testRunId,
      overrides.sellerEmail ?? 'seller@example.com',
      overrides.title ?? 'Synthetic auction',
      overrides.feeBps ?? 1_000,
      overrides.startingPriceCents ?? 10_000,
    ],
  );
  return result.rows[0]!.id;
}

export async function insertBid(
  pool: Pool,
  testRunId: string,
  auctionId: string,
  amountCents = 15_000,
  bidderEmail = 'bidder@example.com',
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO bids (test_run_id, auction_id, bidder_email, amount_cents)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [testRunId, auctionId, bidderEmail, amountCents],
  );
  return result.rows[0]!.id;
}

export async function closeAuction(
  pool: Pool,
  auctionId: string,
  winningBidId: string,
  grossCents: number,
): Promise<void> {
  await pool.query(
    `UPDATE auctions
     SET status = 'closed', winning_bid_id = $2, gross_cents = $3
     WHERE id = $1`,
    [auctionId, winningBidId, grossCents],
  );
}

export async function settleAuction(pool: Pool, auctionId: string): Promise<void> {
  await pool.query(`UPDATE auctions SET status = 'settled' WHERE id = $1`, [auctionId]);
}

export interface SettlementInput {
  feeBps: number;
  grossCents: number;
  commissionCents: number;
  sellerSettlementCents: number;
}

export async function insertSettlement(
  pool: Pool,
  testRunId: string,
  auctionId: string,
  input: SettlementInput,
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO settlements
       (test_run_id, auction_id, fee_bps, gross_cents, commission_cents, seller_settlement_cents)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      testRunId,
      auctionId,
      input.feeBps,
      input.grossCents,
      input.commissionCents,
      input.sellerSettlementCents,
    ],
  );
  return result.rows[0]!.id;
}

export interface InvoiceInput {
  invoiceNumber?: string;
  grossCents: number;
  commissionCents: number;
  sellerNetCents: number;
  invoiceTotalCents: number;
}

export async function insertInvoice(
  pool: Pool,
  testRunId: string,
  auctionId: string,
  input: InvoiceInput,
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO invoices
       (test_run_id, auction_id, invoice_number, gross_cents, commission_cents, seller_net_cents, invoice_total_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      testRunId,
      auctionId,
      input.invoiceNumber ?? `INV-${randomUUID()}`,
      input.grossCents,
      input.commissionCents,
      input.sellerNetCents,
      input.invoiceTotalCents,
    ],
  );
  return result.rows[0]!.id;
}
