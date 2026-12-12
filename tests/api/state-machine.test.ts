import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeAuctionRequest,
  createAuction,
  pay,
  placeBid,
  placeBidOk,
  startApi,
  stopApi,
  type ApiContext,
  type ErrorBody,
} from './helpers.js';

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await stopApi(ctx);
});

function errorCode(res: { json(): unknown }): string {
  return (res.json() as ErrorBody).error.code;
}

describe('state machine through the API', () => {
  it('bid below starting price -> 422 BID_BELOW_STARTING_PRICE', async () => {
    const runId = ctx.runs.make('bid-below-start');
    const auction = await createAuction(ctx.app, runId, { starting_price_cents: 10_000 });
    const res = await placeBid(ctx.app, runId, auction.id, 9_999);
    expect(res.statusCode).toBe(422);
    expect(errorCode(res)).toBe('BID_BELOW_STARTING_PRICE');
  });

  it('bid not strictly higher than the current highest -> 422 BID_NOT_HIGHER', async () => {
    const runId = ctx.runs.make('bid-not-higher');
    const auction = await createAuction(ctx.app, runId);
    await placeBidOk(ctx.app, runId, auction.id, 12_000);
    const equal = await placeBid(ctx.app, runId, auction.id, 12_000);
    expect(equal.statusCode).toBe(422);
    expect(errorCode(equal)).toBe('BID_NOT_HIGHER');
    const lower = await placeBid(ctx.app, runId, auction.id, 11_000);
    expect(lower.statusCode).toBe(422);
    expect(errorCode(lower)).toBe('BID_NOT_HIGHER');
  });

  it('close without bids -> 409 NO_BIDS', async () => {
    const runId = ctx.runs.make('close-no-bids');
    const auction = await createAuction(ctx.app, runId);
    const res = await closeAuctionRequest(ctx.app, runId, auction.id);
    expect(res.statusCode).toBe(409);
    expect(errorCode(res)).toBe('NO_BIDS');
  });

  it('bid on closed -> 409 AUCTION_NOT_OPEN; close twice -> 409', async () => {
    const runId = ctx.runs.make('closed-guards');
    const auction = await createAuction(ctx.app, runId);
    await placeBidOk(ctx.app, runId, auction.id, 15_000);
    const firstClose = await closeAuctionRequest(ctx.app, runId, auction.id);
    expect(firstClose.statusCode).toBe(200);

    const bid = await placeBid(ctx.app, runId, auction.id, 16_000);
    expect(bid.statusCode).toBe(409);
    expect(errorCode(bid)).toBe('AUCTION_NOT_OPEN');

    const secondClose = await closeAuctionRequest(ctx.app, runId, auction.id);
    expect(secondClose.statusCode).toBe(409);
    expect(errorCode(secondClose)).toBe('AUCTION_NOT_OPEN');
  });

  it('pay an open auction -> 409 AUCTION_NOT_CLOSED', async () => {
    const runId = ctx.runs.make('pay-open');
    const auction = await createAuction(ctx.app, runId);
    await placeBidOk(ctx.app, runId, auction.id, 15_000);
    const res = await pay(ctx.app, runId, auction.id, 'pay-open-1', 15_000);
    expect(res.statusCode).toBe(409);
    expect(errorCode(res)).toBe('AUCTION_NOT_CLOSED');
  });

  it('bid on settled -> 409; pay settled with a NEW key -> 409 ALREADY_SETTLED', async () => {
    const runId = ctx.runs.make('settled-guards');
    const auction = await createAuction(ctx.app, runId);
    await placeBidOk(ctx.app, runId, auction.id, 15_000);
    await closeAuctionRequest(ctx.app, runId, auction.id);
    const paid = await pay(ctx.app, runId, auction.id, 'pay-settled-1', 15_000);
    expect(paid.statusCode).toBe(201);

    const bid = await placeBid(ctx.app, runId, auction.id, 16_000);
    expect(bid.statusCode).toBe(409);
    expect(errorCode(bid)).toBe('AUCTION_NOT_OPEN');

    const secondPay = await pay(ctx.app, runId, auction.id, 'pay-settled-2', 15_000);
    expect(secondPay.statusCode).toBe(409);
    expect(errorCode(secondPay)).toBe('ALREADY_SETTLED');
  });

  it('pay with wrong amount -> 422 AMOUNT_MISMATCH and nothing is settled', async () => {
    const runId = ctx.runs.make('pay-wrong-amount');
    const auction = await createAuction(ctx.app, runId);
    await placeBidOk(ctx.app, runId, auction.id, 15_000);
    await closeAuctionRequest(ctx.app, runId, auction.id);
    const res = await pay(ctx.app, runId, auction.id, 'pay-wrong-1', 14_999);
    expect(res.statusCode).toBe(422);
    expect(errorCode(res)).toBe('AMOUNT_MISMATCH');

    const counts = await ctx.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM settlements WHERE auction_id = $1',
      [auction.id],
    );
    expect(counts.rows[0]!.n).toBe(0);
  });

  it('pay without Idempotency-Key -> 400 MISSING_IDEMPOTENCY_KEY', async () => {
    const runId = ctx.runs.make('pay-no-key');
    const auction = await createAuction(ctx.app, runId);
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/auctions/${auction.id}/payments`,
      headers: { 'x-test-run-id': runId },
      payload: { amount_cents: 15_000 },
    });
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('unknown auction id -> 404 NOT_FOUND on GET/bid/close/pay', async () => {
    const runId = ctx.runs.make('unknown-auction');
    const missingId = '00000000-0000-4000-8000-000000000000';
    const get = await ctx.app.inject({
      method: 'GET',
      url: `/auctions/${missingId}`,
      headers: { 'x-test-run-id': runId },
    });
    expect(get.statusCode).toBe(404);
    expect(errorCode(get)).toBe('NOT_FOUND');

    const bid = await placeBid(ctx.app, runId, missingId, 15_000);
    expect(bid.statusCode).toBe(404);

    const close = await closeAuctionRequest(ctx.app, runId, missingId);
    expect(close.statusCode).toBe(404);

    const payment = await pay(ctx.app, runId, missingId, 'pay-missing-1', 15_000);
    expect(payment.statusCode).toBe(404);
  });
});
