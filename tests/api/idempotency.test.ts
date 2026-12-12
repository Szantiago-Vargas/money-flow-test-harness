import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeOk,
  createAuction,
  pay,
  placeBidOk,
  startApi,
  stopApi,
  type ApiContext,
  type ErrorBody,
  type PaymentBody,
} from './helpers.js';

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await stopApi(ctx);
});

async function countRows(table: string, auctionId: string): Promise<number> {
  const result = await ctx.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE auction_id = $1`,
    [auctionId],
  );
  return result.rows[0]!.n;
}

/** Full flow to a closed auction; returns its id and gross. */
async function closedAuction(
  runId: string,
  grossCents = 15_000,
): Promise<{ auctionId: string; grossCents: number }> {
  const auction = await createAuction(ctx.app, runId);
  await placeBidOk(ctx.app, runId, auction.id, grossCents);
  await closeOk(ctx.app, runId, auction.id);
  return { auctionId: auction.id, grossCents };
}

describe('payment idempotency (sequential)', () => {
  it('replay: same key + same amount returns the same body, creates no extra rows', async () => {
    const runId = ctx.runs.make('idem-replay');
    const { auctionId, grossCents } = await closedAuction(runId);

    const first = await pay(ctx.app, runId, auctionId, 'replay-key', grossCents);
    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotent-replay']).toBeUndefined();
    const firstBody = first.json() as PaymentBody;

    const replay = await pay(ctx.app, runId, auctionId, 'replay-key', grossCents);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(replay.json() as PaymentBody).toEqual(firstBody);

    // The replay body is rebuilt from the real rows: it must also equal a
    // direct SQL read of settlements/invoices.
    const settlementRow = await ctx.pool.query<{
      id: string;
      fee_bps: number;
      gross_cents: number;
      commission_cents: number;
      seller_settlement_cents: number;
    }>(
      'SELECT id, fee_bps, gross_cents, commission_cents, seller_settlement_cents FROM settlements WHERE auction_id = $1',
      [auctionId],
    );
    const invoiceRow = await ctx.pool.query<{
      id: string;
      invoice_number: string;
      gross_cents: number;
      commission_cents: number;
      seller_net_cents: number;
      invoice_total_cents: number;
    }>(
      'SELECT id, invoice_number, gross_cents, commission_cents, seller_net_cents, invoice_total_cents FROM invoices WHERE auction_id = $1',
      [auctionId],
    );
    expect(firstBody.settlement).toEqual({
      id: settlementRow.rows[0]!.id,
      auction_id: auctionId,
      fee_bps: settlementRow.rows[0]!.fee_bps,
      gross_cents: settlementRow.rows[0]!.gross_cents,
      commission_cents: settlementRow.rows[0]!.commission_cents,
      seller_settlement_cents: settlementRow.rows[0]!.seller_settlement_cents,
    });
    expect(firstBody.invoice).toEqual({
      id: invoiceRow.rows[0]!.id,
      auction_id: auctionId,
      invoice_number: invoiceRow.rows[0]!.invoice_number,
      gross_cents: invoiceRow.rows[0]!.gross_cents,
      commission_cents: invoiceRow.rows[0]!.commission_cents,
      seller_net_cents: invoiceRow.rows[0]!.seller_net_cents,
      invoice_total_cents: invoiceRow.rows[0]!.invoice_total_cents,
    });

    expect(await countRows('settlements', auctionId)).toBe(1);
    expect(await countRows('invoices', auctionId)).toBe(1);
  });

  it('same key + different amount -> 409 IDEMPOTENCY_CONFLICT and nothing changes', async () => {
    const runId = ctx.runs.make('idem-conflict');
    const { auctionId, grossCents } = await closedAuction(runId);

    const first = await pay(ctx.app, runId, auctionId, 'conflict-key', grossCents);
    expect(first.statusCode).toBe(201);

    const conflict = await pay(ctx.app, runId, auctionId, 'conflict-key', grossCents + 1);
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as ErrorBody).error.code).toBe('IDEMPOTENCY_CONFLICT');

    expect(await countRows('settlements', auctionId)).toBe(1);
    expect(await countRows('invoices', auctionId)).toBe(1);
  });

  it('same key + same amount but a DIFFERENT auction -> 409 IDEMPOTENCY_CONFLICT by payload design, no rows on either auction', async () => {
    const runId = ctx.runs.make('idem-cross-auction');
    const first = await closedAuction(runId);
    const paidFirst = await pay(ctx.app, runId, first.auctionId, 'cross-key', first.grossCents);
    expect(paidFirst.statusCode).toBe(201);

    const second = await closedAuction(runId);
    // Same key, same amount, different auction id: the auction_id inside
    // the canonical payload hash differs, so this conflicts by design at
    // the hash comparison (message: different payload) — not via the
    // defensive settlement.auction_id backstop (different message).
    const cross = await pay(ctx.app, runId, second.auctionId, 'cross-key', second.grossCents);
    expect(cross.statusCode).toBe(409);
    const body = cross.json() as ErrorBody;
    expect(body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(body.error.message).toBe('Idempotency key already used with a different payload');

    expect(await countRows('settlements', second.auctionId)).toBe(0);
    expect(await countRows('invoices', second.auctionId)).toBe(0);
    expect(await countRows('settlements', first.auctionId)).toBe(1);
    expect(await countRows('invoices', first.auctionId)).toBe(1);
  });

  it('failed payment does not burn the key: wrong amount 422, same key + correct amount -> 201', async () => {
    const runId = ctx.runs.make('idem-retry-amount');
    const { auctionId, grossCents } = await closedAuction(runId);

    const wrong = await pay(ctx.app, runId, auctionId, 'retry-key', grossCents - 1);
    expect(wrong.statusCode).toBe(422);
    expect((wrong.json() as ErrorBody).error.code).toBe('AMOUNT_MISMATCH');

    const retry = await pay(ctx.app, runId, auctionId, 'retry-key', grossCents);
    expect(retry.statusCode).toBe(201);
    expect(await countRows('settlements', auctionId)).toBe(1);
    expect(await countRows('invoices', auctionId)).toBe(1);
  });

  it('failed payment does not burn the key: open auction 409, close, same key -> 201', async () => {
    const runId = ctx.runs.make('idem-retry-state');
    const auction = await createAuction(ctx.app, runId);
    await placeBidOk(ctx.app, runId, auction.id, 15_000);

    const early = await pay(ctx.app, runId, auction.id, 'retry-state-key', 15_000);
    expect(early.statusCode).toBe(409);
    expect((early.json() as ErrorBody).error.code).toBe('AUCTION_NOT_CLOSED');

    await closeOk(ctx.app, runId, auction.id);
    const retry = await pay(ctx.app, runId, auction.id, 'retry-state-key', 15_000);
    expect(retry.statusCode).toBe(201);
    expect(await countRows('settlements', auction.id)).toBe(1);
  });
});

describe('test_run_id isolation', () => {
  it('run B cannot read run A auction (404) and cannot bid/pay on it (404)', async () => {
    const runA = ctx.runs.make('iso-a');
    const runB = ctx.runs.make('iso-b');
    const { auctionId } = await closedAuction(runA);

    const get = await ctx.app.inject({
      method: 'GET',
      url: `/auctions/${auctionId}`,
      headers: { 'x-test-run-id': runB },
    });
    expect(get.statusCode).toBe(404);
    expect((get.json() as ErrorBody).error.code).toBe('NOT_FOUND');

    const bid = await ctx.app.inject({
      method: 'POST',
      url: `/auctions/${auctionId}/bids`,
      headers: { 'x-test-run-id': runB },
      payload: { bidder_email: 'bidder@example.com', amount_cents: 20_000 },
    });
    expect(bid.statusCode).toBe(404);

    const payment = await pay(ctx.app, runB, auctionId, 'iso-pay-key', 15_000);
    expect(payment.statusCode).toBe(404);
  });

  it('same Idempotency-Key in a different run succeeds independently', async () => {
    const runA = ctx.runs.make('iso-key-a');
    const runB = ctx.runs.make('iso-key-b');
    const a = await closedAuction(runA);
    const b = await closedAuction(runB);

    const payA = await pay(ctx.app, runA, a.auctionId, 'shared-key', a.grossCents);
    expect(payA.statusCode).toBe(201);
    const payB = await pay(ctx.app, runB, b.auctionId, 'shared-key', b.grossCents);
    expect(payB.statusCode).toBe(201);
    expect((payB.json() as PaymentBody).auction_id).toBe(b.auctionId);
    expect((payA.json() as PaymentBody).auction_id).toBe(a.auctionId);
  });
});
