import { randomUUID } from 'node:crypto';
import { test as base } from '@playwright/test';
import { createPool } from '../src/db/pool.js';
import { cleanupRun } from '../tests/db/helpers.js';
import type { Pool } from '../tests/db/helpers.js';

export { expect } from '@playwright/test';

/**
 * Deterministic seeded PRNG (mulberry32, same algorithm as tests/support).
 * Identical seed => identical generated data on every run and machine.
 * Isolation in parallel runs does NOT come from this data being unique —
 * it comes from the per-test test_run_id (see docs/e2e-guide.md).
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface DataFactory {
  email(name: string): string;
  title(prefix: string): string;
  amountCents(minInclusive: number, maxInclusive: number): number;
}

export function makeDataFactory(seed: number): DataFactory {
  const rand = mulberry32(seed);
  return {
    email: (name) => `${name}@example.com`,
    title: (prefix) => `${prefix} ${Math.floor(rand() * 1_000_000)}`,
    amountCents: (minInclusive, maxInclusive) =>
      minInclusive + Math.floor(rand() * (maxInclusive - minInclusive + 1)),
  };
}

export interface AuctionDbRow {
  status: string;
  fee_bps: number;
  starting_price_cents: number;
  winning_bid_id: string | null;
  gross_cents: number | null;
}

export interface SettlementDbRow {
  gross_cents: number;
  commission_cents: number;
  seller_settlement_cents: number;
  fee_bps: number;
}

export interface InvoiceDbRow {
  invoice_number: string;
  gross_cents: number;
  commission_cents: number;
  seller_net_cents: number;
  invoice_total_cents: number;
}

export interface BidDbRow {
  id: string;
  amount_cents: number;
}

/** Named SQL reads over the db fixture pool, so specs read like stories. */
export interface DbReads {
  auction(id: string): Promise<AuctionDbRow | null>;
  settlement(id: string): Promise<SettlementDbRow | null>;
  invoice(id: string): Promise<InvoiceDbRow | null>;
  bids(id: string): Promise<BidDbRow[]>;
  countForAuction(table: 'bids' | 'settlements' | 'invoices', auctionId: string): Promise<number>;
  sqlCommission(grossCents: number, feeBps: number): Promise<number>;
}

export function makeDbReads(pool: Pool): DbReads {
  return {
    async auction(id) {
      const res = await pool.query<AuctionDbRow>(
        'SELECT status, fee_bps, starting_price_cents, winning_bid_id, gross_cents FROM auctions WHERE id = $1',
        [id],
      );
      return res.rows[0] ?? null;
    },
    async settlement(id) {
      const res = await pool.query<SettlementDbRow>(
        'SELECT gross_cents, commission_cents, seller_settlement_cents, fee_bps FROM settlements WHERE auction_id = $1',
        [id],
      );
      return res.rows[0] ?? null;
    },
    async invoice(id) {
      const res = await pool.query<InvoiceDbRow>(
        `SELECT invoice_number, gross_cents, commission_cents, seller_net_cents, invoice_total_cents
         FROM invoices WHERE auction_id = $1`,
        [id],
      );
      return res.rows[0] ?? null;
    },
    async bids(id) {
      const res = await pool.query<BidDbRow>(
        'SELECT id, amount_cents FROM bids WHERE auction_id = $1 ORDER BY created_at ASC, id ASC',
        [id],
      );
      return res.rows;
    },
    async countForAuction(table, auctionId) {
      const res = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE auction_id = $1`,
        [auctionId],
      );
      return res.rows[0]!.n;
    },
    async sqlCommission(grossCents, feeBps) {
      const res = await pool.query<{ commission_cents: number }>(
        'SELECT calc_commission_cents($1::bigint, $2::int) AS commission_cents',
        [grossCents, feeBps],
      );
      return res.rows[0]!.commission_cents;
    },
  };
}

interface Fixtures {
  runId: string;
  db: Pool;
  dbReads: DbReads;
  data: DataFactory;
}

export const test = base.extend<Fixtures>({
  // Unique per test (worker + uuid). Cleanup deletes ONLY this run's rows,
  // using the existing privileged cleanup helper, after the test finishes
  // (pass or fail).
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring
  runId: async ({}, use, testInfo) => {
    const runId = `e2e-${testInfo.workerIndex}-${randomUUID()}`;
    await use(runId);
    const pool = createPool();
    try {
      await cleanupRun(pool, runId);
    } finally {
      await pool.end();
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring
  db: async ({}, use) => {
    const pool = createPool();
    await use(pool);
    await pool.end();
  },
  dbReads: async ({ db }, use) => {
    await use(makeDbReads(db));
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring
  data: async ({}, use) => {
    await use(makeDataFactory(42));
  },
});
