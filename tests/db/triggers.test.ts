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
  withPrivilegedRollback,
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

/**
 * Auction taken all the way to settled, with one bid. The settlement and
 * invoice are inserted while it is still 'closed' (migration 003 requires
 * both rows to exist before the closed -> settled transition).
 */
async function settledAuction(testRunId: string): Promise<{
  auctionId: string;
  settlementId: string;
  invoiceId: string;
}> {
  const auctionId = await insertAuction(pool, testRunId);
  const bidId = await insertBid(pool, testRunId, auctionId, 15_000);
  await closeAuction(pool, auctionId, bidId, 15_000);
  const settlementId = await insertSettlement(pool, testRunId, auctionId, {
    feeBps: 1_000,
    grossCents: 15_000,
    commissionCents: 1_500,
    sellerSettlementCents: 13_500,
  });
  const invoiceId = await insertInvoice(pool, testRunId, auctionId, {
    grossCents: 15_000,
    commissionCents: 1_500,
    sellerNetCents: 13_500,
    invoiceTotalCents: 15_000,
  });
  await settleAuction(pool, auctionId);
  return { auctionId, settlementId, invoiceId };
}

describe('settled auctions are terminal (default: BLOCKED)', () => {
  it('allows the closed -> settled transition without any setting', async () => {
    const runId = runs.make('transition');
    const auctionId = await insertAuction(pool, runId);
    const bidId = await insertBid(pool, runId, auctionId, 15_000);
    await closeAuction(pool, auctionId, bidId, 15_000);
    // Settlement + invoice must exist (inserted while closed) before settling.
    await insertSettlement(pool, runId, auctionId, {
      feeBps: 1_000,
      grossCents: 15_000,
      commissionCents: 1_500,
      sellerSettlementCents: 13_500,
    });
    await insertInvoice(pool, runId, auctionId, {
      grossCents: 15_000,
      commissionCents: 1_500,
      sellerNetCents: 13_500,
      invoiceTotalCents: 15_000,
    });
    await expect(settleAuction(pool, auctionId)).resolves.toBeUndefined();
  });

  it('allows updating an open (non-settled) auction by default', async () => {
    const runId = runs.make('open-update');
    const auctionId = await insertAuction(pool, runId);
    await expect(
      pool.query(`UPDATE auctions SET title = 'Renamed' WHERE id = $1`, [auctionId]),
    ).resolves.toBeDefined();
  });

  it('blocks UPDATE of a settled auction by default', async () => {
    const runId = runs.make('settled-update-blocked');
    const { auctionId } = await settledAuction(runId);
    await expect(
      pool.query(`UPDATE auctions SET title = 'Tampered' WHERE id = $1`, [auctionId]),
    ).rejects.toThrow(/is settled and cannot be modified or deleted/);
  });

  it('blocks DELETE of a settled auction by default', async () => {
    const runId = runs.make('settled-delete-blocked');
    const { auctionId } = await settledAuction(runId);
    await expect(pool.query('DELETE FROM auctions WHERE id = $1', [auctionId])).rejects.toThrow(
      /is settled and cannot be modified or deleted/,
    );
  });

  it('allows UPDATE of a settled auction ONLY inside a privileged transaction', async () => {
    const runId = runs.make('settled-update-privileged');
    const { auctionId } = await settledAuction(runId);
    const title = await withPrivilegedRollback(pool, async (client) => {
      await client.query(`UPDATE auctions SET title = 'Privileged' WHERE id = $1`, [auctionId]);
      const result = await client.query<{ title: string }>(
        'SELECT title FROM auctions WHERE id = $1',
        [auctionId],
      );
      return result.rows[0]!.title;
    });
    expect(title).toBe('Privileged');
    // Rolled back: the original title is untouched.
    const after = await pool.query<{ title: string }>('SELECT title FROM auctions WHERE id = $1', [
      auctionId,
    ]);
    expect(after.rows[0]!.title).not.toBe('Privileged');
  });
});

describe('settlements and invoices are append-only (default: BLOCKED)', () => {
  it('blocks UPDATE and DELETE on settlements by default', async () => {
    const runId = runs.make('settlement-append-only');
    const { settlementId } = await settledAuction(runId);
    await expect(
      pool.query('UPDATE settlements SET commission_cents = 0 WHERE id = $1', [settlementId]),
    ).rejects.toThrow(/is append-only: UPDATE\/DELETE require the privileged-write escape hatch/);
    await expect(
      pool.query('DELETE FROM settlements WHERE id = $1', [settlementId]),
    ).rejects.toThrow(/is append-only: UPDATE\/DELETE require the privileged-write escape hatch/);
  });

  it('blocks UPDATE and DELETE on invoices by default', async () => {
    const runId = runs.make('invoice-append-only');
    const { invoiceId } = await settledAuction(runId);
    await expect(
      pool.query('UPDATE invoices SET commission_cents = 0 WHERE id = $1', [invoiceId]),
    ).rejects.toThrow(/is append-only: UPDATE\/DELETE require the privileged-write escape hatch/);
    await expect(pool.query('DELETE FROM invoices WHERE id = $1', [invoiceId])).rejects.toThrow(
      /is append-only: UPDATE\/DELETE require the privileged-write escape hatch/,
    );
  });

  it('allows settlement UPDATE only inside a privileged transaction', async () => {
    const runId = runs.make('settlement-privileged');
    const { settlementId } = await settledAuction(runId);
    const updated = await withPrivilegedRollback(pool, async (client) => {
      await client.query(
        'UPDATE settlements SET commission_cents = 1501, seller_settlement_cents = 13499 WHERE id = $1',
        [settlementId],
      );
      const result = await client.query<{ commission_cents: number }>(
        'SELECT commission_cents FROM settlements WHERE id = $1',
        [settlementId],
      );
      return result.rows[0]!.commission_cents;
    });
    expect(updated).toBe(1501);
  });
});

describe('bids require an open auction', () => {
  it('rejects a bid on a closed auction', async () => {
    const runId = runs.make('bid-closed');
    const auctionId = await insertAuction(pool, runId);
    const bidId = await insertBid(pool, runId, auctionId, 15_000);
    await closeAuction(pool, auctionId, bidId, 15_000);
    await expect(insertBid(pool, runId, auctionId, 16_000)).rejects.toThrow(
      /is not open \(status = closed\)/,
    );
  });

  it('rejects a bid on a settled auction', async () => {
    const runId = runs.make('bid-settled');
    const { auctionId } = await settledAuction(runId);
    await expect(insertBid(pool, runId, auctionId, 16_000)).rejects.toThrow(
      /is not open \(status = settled\)/,
    );
  });

  it('accepts a bid on an open auction', async () => {
    const runId = runs.make('bid-open');
    const auctionId = await insertAuction(pool, runId);
    await expect(insertBid(pool, runId, auctionId, 16_000)).resolves.toBeDefined();
  });
});
