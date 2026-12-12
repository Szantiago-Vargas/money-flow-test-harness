import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_GROSS_CENTS } from '../../src/money/money.js';
import {
  RunRegistry,
  closeAuction,
  createPool,
  insertAuction,
  insertBid,
  type Pool,
} from './helpers.js';

let pool: Pool;
const runs = new RunRegistry();

beforeAll(() => {
  pool = createPool();
});

afterAll(async () => {
  await runs.cleanAll(pool);
  await pool.end();
});

describe('BIGINT -> JS parser (OID 20)', () => {
  it('returns a JS number for ordinary BIGINT money values', async () => {
    const result = await pool.query<{ v: number }>('SELECT 100000000000::bigint AS v');
    expect(typeof result.rows[0]!.v).toBe('number');
    expect(result.rows[0]!.v).toBe(MAX_GROSS_CENTS);
  });

  it('returns numbers (not strings) for stored money columns', async () => {
    const runId = runs.make('bigint-column');
    const auctionId = await insertAuction(pool, runId);
    const bidId = await insertBid(pool, runId, auctionId, 15_000);
    await closeAuction(pool, auctionId, bidId, 15_000);
    const result = await pool.query<{ gross_cents: number }>(
      'SELECT gross_cents FROM auctions WHERE id = $1',
      [auctionId],
    );
    expect(typeof result.rows[0]!.gross_cents).toBe('number');
    expect(result.rows[0]!.gross_cents).toBe(15_000);
  });

  it('throws instead of silently rounding an unsafe BIGINT value', async () => {
    // 2^53 + 1: cannot be represented exactly as a JS number.
    await expect(pool.query('SELECT 9007199254740993::bigint AS v')).rejects.toThrow(
      /is not a safe integer and cannot be used as money/,
    );
  });
});

describe('database enforces the MAX_GROSS_CENTS ceiling', () => {
  it('rejects storing a bid above MAX_GROSS_CENTS', async () => {
    const runId = runs.make('bigint-max-bid');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertBid(pool, runId, auctionId, MAX_GROSS_CENTS + 1)).rejects.toThrow(
      /violates check constraint "bids_amount_cents_check"/,
    );
  });
});
