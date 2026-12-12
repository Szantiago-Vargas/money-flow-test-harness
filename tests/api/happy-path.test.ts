import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_GROSS_CENTS, calcCommissionCents } from '../../src/money/money.js';
import {
  closeOk,
  createAuction,
  payOk,
  placeBidOk,
  startApi,
  stopApi,
  type ApiContext,
} from './helpers.js';

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await stopApi(ctx);
});

function bigIntOracle(grossCents: number, feeBps: number): number {
  return Number((BigInt(grossCents) * BigInt(feeBps) + 5_000n) / 10_000n);
}

describe('happy path end to end through the API', () => {
  it('create -> 3 bids -> close -> pay, and the money reconciles in SQL', async () => {
    const runId = ctx.runs.make('happy');
    const auction = await createAuction(ctx.app, runId, {
      starting_price_cents: 10_000,
      fee_bps: 1_000,
    });
    await placeBidOk(ctx.app, runId, auction.id, 10_000, 'first@example.com');
    await placeBidOk(ctx.app, runId, auction.id, 12_500, 'second@example.com');
    const winningBid = await placeBidOk(ctx.app, runId, auction.id, 15_000, 'third@example.com');

    const closed = await closeOk(ctx.app, runId, auction.id);
    expect(closed.status).toBe('closed');
    expect(closed.winning_bid_id).toBe(winningBid.id);
    expect(closed.gross_cents).toBe(15_000);

    const payment = await payOk(ctx.app, runId, auction.id, 'pay-happy-1', 15_000);
    expect(payment.status).toBe('settled');
    expect(payment.auction_id).toBe(auction.id);
    expect(payment.invoice.invoice_number).toBe(`INV-${auction.id}`);
    // 10% of 15000 = 1500 exactly.
    expect(payment.settlement).toMatchObject({
      fee_bps: 1_000,
      gross_cents: 15_000,
      commission_cents: 1_500,
      seller_settlement_cents: 13_500,
    });

    // Direct SQL verification — independent of the API response.
    const settlement = await ctx.pool.query<{
      gross_cents: number;
      commission_cents: number;
      seller_settlement_cents: number;
      fee_bps: number;
    }>(
      'SELECT gross_cents, commission_cents, seller_settlement_cents, fee_bps FROM settlements WHERE auction_id = $1',
      [auction.id],
    );
    expect(settlement.rows).toHaveLength(1);
    expect(settlement.rows[0]!.gross_cents).toBe(
      settlement.rows[0]!.commission_cents + settlement.rows[0]!.seller_settlement_cents,
    );

    const invoice = await ctx.pool.query<{
      gross_cents: number;
      commission_cents: number;
      seller_net_cents: number;
      invoice_total_cents: number;
    }>(
      'SELECT gross_cents, commission_cents, seller_net_cents, invoice_total_cents FROM invoices WHERE auction_id = $1',
      [auction.id],
    );
    expect(invoice.rows).toHaveLength(1);
    expect(invoice.rows[0]!.invoice_total_cents).toBe(invoice.rows[0]!.gross_cents);
    expect(invoice.rows[0]!.gross_cents).toBe(
      invoice.rows[0]!.commission_cents + invoice.rows[0]!.seller_net_cents,
    );

    // Commission equals BOTH the independent BigInt oracle and the SQL function.
    const expected = bigIntOracle(15_000, 1_000);
    expect(settlement.rows[0]!.commission_cents).toBe(expected);
    expect(calcCommissionCents(15_000, 1_000)).toBe(expected);
    const sqlCommission = await ctx.pool.query<{ commission_cents: number }>(
      'SELECT calc_commission_cents(15000, 1000) AS commission_cents',
    );
    expect(sqlCommission.rows[0]!.commission_cents).toBe(expected);
    expect(MAX_GROSS_CENTS).toBe(100_000_000_000);

    const state = await ctx.pool.query<{ status: string }>(
      'SELECT status FROM auctions WHERE id = $1',
      [auction.id],
    );
    expect(state.rows[0]!.status).toBe('settled');

    // GET returns the full picture.
    const getRes = await ctx.app.inject({
      method: 'GET',
      url: `/auctions/${auction.id}`,
      headers: { 'x-test-run-id': runId },
    });
    expect(getRes.statusCode).toBe(200);
    const fetched = getRes.json() as {
      status: string;
      bids: Array<{ amount_cents: number }>;
      settlement: { commission_cents: number } | null;
      invoice: { invoice_total_cents: number } | null;
    };
    expect(fetched.status).toBe('settled');
    expect(fetched.bids.map((b) => b.amount_cents)).toEqual([10_000, 12_500, 15_000]);
    expect(fetched.settlement?.commission_cents).toBe(1_500);
    expect(fetched.invoice?.invoice_total_cents).toBe(15_000);
  });

  it('rejects requests without X-Test-Run-Id (400) and unknown routes (404 shape)', async () => {
    const noHeader = await ctx.app.inject({
      method: 'POST',
      url: '/auctions',
      payload: {
        seller_email: 'seller@example.com',
        title: 'x',
        starting_price_cents: 100,
        fee_bps: 100,
      },
    });
    expect(noHeader.statusCode).toBe(400);
    expect((noHeader.json() as { error: { code: string } }).error.code).toBe('MISSING_TEST_RUN_ID');

    const unknown = await ctx.app.inject({ method: 'GET', url: '/nope' });
    expect(unknown.statusCode).toBe(404);
    expect((unknown.json() as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });
});
