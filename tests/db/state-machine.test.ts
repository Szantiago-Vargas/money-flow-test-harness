import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RunRegistry,
  closeAuction,
  createPool,
  insertAuction,
  insertBid,
  insertInvoice,
  insertSettlement,
  settleAuction,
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

const SETTLEMENT = {
  feeBps: 1_000,
  grossCents: 15_000,
  commissionCents: 1_500,
  sellerSettlementCents: 13_500,
};

const INVOICE = {
  grossCents: 15_000,
  commissionCents: 1_500,
  sellerNetCents: 13_500,
  invoiceTotalCents: 15_000,
};

async function closedAuction(testRunId: string): Promise<{ auctionId: string; bidId: string }> {
  const auctionId = await insertAuction(pool, testRunId);
  const bidId = await insertBid(pool, testRunId, auctionId, 15_000);
  await closeAuction(pool, auctionId, bidId, 15_000);
  return { auctionId, bidId };
}

describe('auction status transitions (migration 003)', () => {
  it('allows open -> closed and no-status-change updates', async () => {
    const runId = runs.make('transition-ok');
    const { auctionId } = await closedAuction(runId);
    await expect(
      pool.query(`UPDATE auctions SET title = 'Still closed' WHERE id = $1`, [auctionId]),
    ).resolves.toBeDefined();
  });

  it('rejects open -> settled (skipping closed)', async () => {
    const runId = runs.make('transition-skip');
    const auctionId = await insertAuction(pool, runId);
    const bidId = await insertBid(pool, runId, auctionId, 15_000);
    // Winner/gross are set so only the transition rule can reject this.
    await expect(
      pool.query(
        `UPDATE auctions SET status = 'settled', winning_bid_id = $2, gross_cents = 15000 WHERE id = $1`,
        [auctionId, bidId],
      ),
    ).rejects.toThrow(/invalid status transition open -> settled/);
  });

  it('rejects closed -> open', async () => {
    const runId = runs.make('transition-backwards');
    const { auctionId } = await closedAuction(runId);
    await expect(
      pool.query(`UPDATE auctions SET status = 'open' WHERE id = $1`, [auctionId]),
    ).rejects.toThrow(/invalid status transition|auctions_open_no_winner_check/);
  });

  it('rejects any transition out of settled', async () => {
    const runId = runs.make('transition-out-of-settled');
    const { auctionId } = await closedAuction(runId);
    await insertSettlement(pool, runId, auctionId, SETTLEMENT);
    await insertInvoice(pool, runId, auctionId, INVOICE);
    await settleAuction(pool, auctionId);
    await expect(
      pool.query(`UPDATE auctions SET status = 'closed' WHERE id = $1`, [auctionId]),
    ).rejects.toThrow(/settled|invalid status transition/);
  });
});

describe('immutable auction columns (migration 003)', () => {
  it.each([
    ['fee_bps', 'UPDATE auctions SET fee_bps = 2000 WHERE id = $1'],
    ['seller_email', `UPDATE auctions SET seller_email = 'other@example.com' WHERE id = $1`],
    ['test_run_id', `UPDATE auctions SET test_run_id = 'someone-elses-run' WHERE id = $1`],
    ['starting_price_cents', 'UPDATE auctions SET starting_price_cents = 20000 WHERE id = $1'],
  ])('rejects changing %s after creation', async (_label, sql) => {
    const runId = runs.make('immutable');
    const auctionId = await insertAuction(pool, runId);
    await expect(pool.query(sql, [auctionId])).rejects.toThrow(/immutable/);
  });

  it('rejects changing the auction id', async () => {
    const runId = runs.make('immutable-id');
    const auctionId = await insertAuction(pool, runId);
    await expect(
      pool.query('UPDATE auctions SET id = $2 WHERE id = $1', [auctionId, randomUUID()]),
    ).rejects.toThrow(/immutable/);
  });

  it('freezes winning_bid_id and gross_cents once the auction leaves open', async () => {
    const runId = runs.make('winner-frozen');
    const auctionId = await insertAuction(pool, runId);
    const winningBidId = await insertBid(pool, runId, auctionId, 15_000);
    const secondBidId = await insertBid(pool, runId, auctionId, 16_000);
    await closeAuction(pool, auctionId, winningBidId, 15_000);
    await expect(
      pool.query('UPDATE auctions SET gross_cents = 16000 WHERE id = $1', [auctionId]),
    ).rejects.toThrow(/immutable once the auction leaves open/);
    await expect(
      pool.query('UPDATE auctions SET winning_bid_id = $2 WHERE id = $1', [auctionId, secondBidId]),
    ).rejects.toThrow(/immutable once the auction leaves open/);
  });
});

describe('closed -> settled requires settlement and invoice first (migration 003)', () => {
  it('rejects settling with neither row present', async () => {
    const runId = runs.make('settle-gate-none');
    const { auctionId } = await closedAuction(runId);
    await expect(settleAuction(pool, auctionId)).rejects.toThrow(/settlement and invoice/);
  });

  it('rejects settling with only a settlement', async () => {
    const runId = runs.make('settle-gate-settlement-only');
    const { auctionId } = await closedAuction(runId);
    await insertSettlement(pool, runId, auctionId, SETTLEMENT);
    await expect(settleAuction(pool, auctionId)).rejects.toThrow(/settlement and invoice/);
  });

  it('rejects settling with only an invoice', async () => {
    const runId = runs.make('settle-gate-invoice-only');
    const { auctionId } = await closedAuction(runId);
    await insertInvoice(pool, runId, auctionId, INVOICE);
    await expect(settleAuction(pool, auctionId)).rejects.toThrow(/settlement and invoice/);
  });

  it('allows settling once both rows exist', async () => {
    const runId = runs.make('settle-gate-both');
    const { auctionId } = await closedAuction(runId);
    await insertSettlement(pool, runId, auctionId, SETTLEMENT);
    await insertInvoice(pool, runId, auctionId, INVOICE);
    await expect(settleAuction(pool, auctionId)).resolves.toBeUndefined();
  });
});

describe('settlement/invoice INSERT only while closed (migration 003)', () => {
  it('rejects a settlement insert on an open auction', async () => {
    const runId = runs.make('financial-open-settlement');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertSettlement(pool, runId, auctionId, SETTLEMENT)).rejects.toThrow(
      /requires auction .* to be closed/,
    );
  });

  it('rejects an invoice insert on an open auction', async () => {
    const runId = runs.make('financial-open-invoice');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertInvoice(pool, runId, auctionId, INVOICE)).rejects.toThrow(
      /requires auction .* to be closed/,
    );
  });

  it('rejects a settlement insert on a settled auction', async () => {
    const runId = runs.make('financial-settled-settlement');
    const { auctionId } = await closedAuction(runId);
    await insertSettlement(pool, runId, auctionId, SETTLEMENT);
    await insertInvoice(pool, runId, auctionId, INVOICE);
    await settleAuction(pool, auctionId);
    await expect(insertSettlement(pool, runId, auctionId, SETTLEMENT)).rejects.toThrow(/closed/);
  });
});

describe('TRUNCATE is blocked by default (migration 003)', () => {
  it.each(['auctions', 'settlements', 'invoices'])(
    'blocks TRUNCATE %s without the privileged setting',
    async (table) => {
      const runId = runs.make(`truncate-${table}`);
      await insertAuction(pool, runId);
      // CASCADE so the FK "referenced table" refusal is not what blocks us —
      // the statement-level guard trigger must be what raises.
      await expect(pool.query(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(/TRUNCATE/);
    },
  );
});
