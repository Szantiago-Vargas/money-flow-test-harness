import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_GROSS_CENTS } from '../../src/money/money.js';
import {
  RunRegistry,
  closeAuction,
  createPool,
  insertAuction,
  insertBid,
  insertInvoice,
  insertSettlement,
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

/** Create an auction with one bid and close it (winning bid = that bid). */
async function closedAuctionWithBid(
  testRunId: string,
  grossCents = 15_000,
): Promise<{ auctionId: string; bidId: string }> {
  const auctionId = await insertAuction(pool, testRunId);
  const bidId = await insertBid(pool, testRunId, auctionId, grossCents);
  await closeAuction(pool, auctionId, bidId, grossCents);
  return { auctionId, bidId };
}

describe('auctions checks', () => {
  it('rejects fee_bps above 10000 and below 0', async () => {
    const runId = runs.make('fee');
    await expect(insertAuction(pool, runId, { feeBps: 10_001 })).rejects.toThrow(
      /violates check constraint "auctions_fee_bps_check"/,
    );
    await expect(insertAuction(pool, runId, { feeBps: -1 })).rejects.toThrow(
      /violates check constraint "auctions_fee_bps_check"/,
    );
  });

  it('rejects a zero or negative starting price (a bid/start must be > 0)', async () => {
    const runId = runs.make('start-price');
    await expect(insertAuction(pool, runId, { startingPriceCents: 0 })).rejects.toThrow(
      /violates check constraint "auctions_starting_price_cents_check"/,
    );
  });

  it('rejects a starting price above MAX_GROSS_CENTS', async () => {
    const runId = runs.make('max-start');
    await expect(
      insertAuction(pool, runId, { startingPriceCents: MAX_GROSS_CENTS + 1 }),
    ).rejects.toThrow(/violates check constraint "auctions_starting_price_cents_check"/);
  });

  it('rejects a status outside open/closed/settled', async () => {
    const runId = runs.make('status');
    // Winner/gross are present so auctions_non_open_requires_winner_check (non-open must have a
    // winner) is satisfied — only the status enum CHECK can reject this.
    const auctionId = await insertAuction(pool, runId);
    const bidId = await insertBid(pool, runId, auctionId, 15_000);
    await expect(
      pool.query(
        `INSERT INTO auctions (test_run_id, seller_email, title, status, fee_bps, starting_price_cents, winning_bid_id, gross_cents)
         VALUES ($1, 'seller@example.com', 'x', 'pending', 100, 1000, $2, 15000)`,
        [runId, bidId],
      ),
    ).rejects.toThrow(/violates check constraint "auctions_status_check"/);
  });

  it('rejects a closed auction without winning bid and gross', async () => {
    const runId = runs.make('closed-no-winner');
    await expect(
      pool.query(
        `INSERT INTO auctions (test_run_id, seller_email, title, status, fee_bps, starting_price_cents)
         VALUES ($1, 'seller@example.com', 'x', 'closed', 100, 1000)`,
        [runId],
      ),
    ).rejects.toThrow(/violates check constraint "auctions_non_open_requires_winner_check"/);
  });

  it('rejects a non-synthetic seller email', async () => {
    const runId = runs.make('email');
    await expect(
      insertAuction(pool, runId, { sellerEmail: 'seller@real-company.com' }),
    ).rejects.toThrow(/violates check constraint "auctions_seller_email_check"/);
  });

  it('rejects a missing test_run_id', async () => {
    await expect(
      pool.query(
        `INSERT INTO auctions (seller_email, title, fee_bps, starting_price_cents)
         VALUES ('seller@example.com', 'x', 100, 1000)`,
      ),
    ).rejects.toThrow(
      /null value in column "test_run_id" of relation "auctions" violates not-null constraint/,
    );
  });

  it('rejects closing with gross_cents above MAX_GROSS_CENTS', async () => {
    const runId = runs.make('max-gross');
    const auctionId = await insertAuction(pool, runId);
    const bidId = await insertBid(pool, runId, auctionId, 15_000);
    await expect(closeAuction(pool, auctionId, bidId, MAX_GROSS_CENTS + 1)).rejects.toThrow(
      /violates check constraint "auctions_gross_cents_check"/,
    );
  });
});

describe('winner integrity', () => {
  it('closes an auction with its own winning bid', async () => {
    const runId = runs.make('winner-ok');
    const { auctionId, bidId } = await closedAuctionWithBid(runId);
    const result = await pool.query<{
      status: string;
      winning_bid_id: string;
      gross_cents: number;
    }>('SELECT status, winning_bid_id, gross_cents FROM auctions WHERE id = $1', [auctionId]);
    expect(result.rows[0]).toEqual({
      status: 'closed',
      winning_bid_id: bidId,
      gross_cents: 15_000,
    });
  });

  it("rejects closing with another auction's bid as winner (composite FK)", async () => {
    const runId = runs.make('winner-wrong');
    const auctionId = await insertAuction(pool, runId);
    const otherAuctionId = await insertAuction(pool, runId);
    const otherBidId = await insertBid(pool, runId, otherAuctionId, 20_000);
    await expect(closeAuction(pool, auctionId, otherBidId, 20_000)).rejects.toThrow(
      /violates foreign key constraint "auctions_winning_bid_fk"/,
    );
  });

  it('rejects creating an open auction that already carries a gross_cents', async () => {
    const runId = runs.make('open-with-gross-insert');
    await expect(
      pool.query(
        `INSERT INTO auctions (test_run_id, seller_email, title, status, fee_bps, starting_price_cents, gross_cents)
         VALUES ($1, 'seller@example.com', 'x', 'open', 100, 1000, 5000)`,
        [runId],
      ),
    ).rejects.toThrow(/violates check constraint "auctions_open_no_winner_check"/);
  });

  it('rejects setting gross_cents on an open auction (reverse CHECK)', async () => {
    const runId = runs.make('open-with-gross-update');
    const auctionId = await insertAuction(pool, runId);
    await expect(
      pool.query('UPDATE auctions SET gross_cents = 5000 WHERE id = $1', [auctionId]),
    ).rejects.toThrow(/violates check constraint "auctions_open_no_winner_check"/);
  });

  it('rejects setting winning_bid_id on an open auction (reverse CHECK)', async () => {
    const runId = runs.make('open-with-winner-update');
    const auctionId = await insertAuction(pool, runId);
    const bidId = await insertBid(pool, runId, auctionId, 15_000);
    await expect(
      pool.query('UPDATE auctions SET winning_bid_id = $2 WHERE id = $1', [auctionId, bidId]),
    ).rejects.toThrow(/violates check constraint "auctions_open_no_winner_check"/);
  });

  it('rejects bids whose test_run_id does not match the auction run', async () => {
    const runId = runs.make('bid-run');
    const otherRunId = runs.make('bid-run-other');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertBid(pool, otherRunId, auctionId)).rejects.toThrow(
      /violates foreign key constraint "bids_auction_id_test_run_id_fkey"/,
    );
  });
});

describe('anchored synthetic-email boundary (migration 003)', () => {
  const INVALID_EMAILS = [
    'a@example.com.evil.org',
    'a@example.comcast.net',
    'a@example.com@gmail.com',
  ];

  it.each(INVALID_EMAILS)('rejects seller_email %s', async (email) => {
    const runId = runs.make('email-invalid-seller');
    await expect(insertAuction(pool, runId, { sellerEmail: email })).rejects.toThrow(
      /violates check constraint "auctions_seller_email_check"/,
    );
  });

  it.each(INVALID_EMAILS)('rejects bidder_email %s', async (email) => {
    const runId = runs.make('email-invalid-bidder');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertBid(pool, runId, auctionId, 15_000, email)).rejects.toThrow(
      /violates check constraint "bids_bidder_email_check"/,
    );
  });

  it('accepts a@example.com for seller and bidder, case-insensitively', async () => {
    const runId = runs.make('email-valid');
    const auctionId = await insertAuction(pool, runId, { sellerEmail: 'a@example.com' });
    await expect(insertBid(pool, runId, auctionId, 15_000, 'a@example.com')).resolves.toBeDefined();
    await expect(
      insertAuction(pool, runId, { sellerEmail: 'Seller@EXAMPLE.COM' }),
    ).resolves.toBeDefined();
  });
});

describe('bids checks', () => {
  it('rejects a zero bid and a negative bid', async () => {
    const runId = runs.make('bid-amount');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertBid(pool, runId, auctionId, 0)).rejects.toThrow(
      /violates check constraint "bids_amount_cents_check"/,
    );
    await expect(insertBid(pool, runId, auctionId, -100)).rejects.toThrow(
      /violates check constraint "bids_amount_cents_check"/,
    );
  });

  it('rejects a bid above MAX_GROSS_CENTS', async () => {
    const runId = runs.make('bid-max');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertBid(pool, runId, auctionId, MAX_GROSS_CENTS + 1)).rejects.toThrow(
      /violates check constraint "bids_amount_cents_check"/,
    );
  });
});

describe('settlements checks', () => {
  it('stores the fee_bps snapshot from settlement time', async () => {
    const runId = runs.make('settlement-snapshot');
    const { auctionId } = await closedAuctionWithBid(runId);
    await insertSettlement(pool, runId, auctionId, {
      feeBps: 777,
      grossCents: 15_000,
      commissionCents: 1_166,
      sellerSettlementCents: 13_834,
    });
    const result = await pool.query<{ fee_bps: number }>(
      'SELECT fee_bps FROM settlements WHERE auction_id = $1',
      [auctionId],
    );
    expect(result.rows[0]!.fee_bps).toBe(777);
  });

  it('rejects a settlement that is off by one cent (conservation CHECK)', async () => {
    const runId = runs.make('settlement-off-by-one');
    const { auctionId } = await closedAuctionWithBid(runId);
    await expect(
      insertSettlement(pool, runId, auctionId, {
        feeBps: 1_000,
        grossCents: 15_000,
        commissionCents: 1_501, // 1 cent too much; seller unchanged
        sellerSettlementCents: 13_500,
      }),
    ).rejects.toThrow(/violates check constraint "settlements_conservation_check"/);
  });

  it('rejects a negative commission', async () => {
    const runId = runs.make('settlement-negative');
    const { auctionId } = await closedAuctionWithBid(runId);
    await expect(
      insertSettlement(pool, runId, auctionId, {
        feeBps: 1_000,
        grossCents: 15_000,
        commissionCents: -1,
        sellerSettlementCents: 15_001,
      }),
    ).rejects.toThrow(/violates check constraint "settlements_commission_cents_check"/);
  });

  it('rejects a second settlement for the same auction (UNIQUE)', async () => {
    const runId = runs.make('settlement-duplicate');
    const { auctionId } = await closedAuctionWithBid(runId);
    const input = {
      feeBps: 1_000,
      grossCents: 15_000,
      commissionCents: 1_500,
      sellerSettlementCents: 13_500,
    };
    await insertSettlement(pool, runId, auctionId, input);
    await expect(insertSettlement(pool, runId, auctionId, input)).rejects.toThrow(
      /duplicate key value violates unique constraint "settlements_auction_id_key"/,
    );
  });
});

describe('invoices checks', () => {
  it('rejects invoice_total_cents different from gross_cents', async () => {
    const runId = runs.make('invoice-total');
    const { auctionId } = await closedAuctionWithBid(runId);
    await expect(
      insertInvoice(pool, runId, auctionId, {
        grossCents: 15_000,
        commissionCents: 1_500,
        sellerNetCents: 13_500,
        invoiceTotalCents: 15_001,
      }),
    ).rejects.toThrow(/violates check constraint "invoices_total_equals_gross_check"/);
  });

  it('rejects an invoice whose breakdown does not add up to gross', async () => {
    const runId = runs.make('invoice-breakdown');
    const { auctionId } = await closedAuctionWithBid(runId);
    await expect(
      insertInvoice(pool, runId, auctionId, {
        grossCents: 15_000,
        commissionCents: 1_500,
        sellerNetCents: 13_499, // 1 cent missing
        invoiceTotalCents: 15_000,
      }),
    ).rejects.toThrow(/violates check constraint "invoices_breakdown_check"/);
  });

  it('rejects a second invoice for the same auction (UNIQUE)', async () => {
    const runId = runs.make('invoice-duplicate');
    const { auctionId } = await closedAuctionWithBid(runId);
    const input = {
      grossCents: 15_000,
      commissionCents: 1_500,
      sellerNetCents: 13_500,
      invoiceTotalCents: 15_000,
    };
    await insertInvoice(pool, runId, auctionId, input);
    await expect(insertInvoice(pool, runId, auctionId, input)).rejects.toThrow(
      /duplicate key value violates unique constraint "invoices_auction_id_key"/,
    );
  });
});

describe('idempotency_keys namespace', () => {
  async function insertKey(testRunId: string, key: string): Promise<void> {
    await pool.query(
      `INSERT INTO idempotency_keys (test_run_id, idempotency_key, operation, payload_hash, amount_cents)
       VALUES ($1, $2, 'settle', 'abc123', 15000)`,
      [testRunId, key],
    );
  }

  it('rejects the same key twice inside one run (UNIQUE test_run_id + key)', async () => {
    const runId = runs.make('idem-dup');
    await insertKey(runId, 'settle-auction-1');
    await expect(insertKey(runId, 'settle-auction-1')).rejects.toThrow(
      /duplicate key value violates unique constraint "idempotency_keys_test_run_id_idempotency_key_key"/,
    );
  });

  it('allows the same key in a different run (test_run_id is the namespace)', async () => {
    const runA = runs.make('idem-a');
    const runB = runs.make('idem-b');
    await insertKey(runA, 'shared-key');
    await expect(insertKey(runB, 'shared-key')).resolves.toBeUndefined();
  });
});
