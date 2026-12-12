import type { Writable } from 'node:stream';
import { expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/api/app.js';
import { RunRegistry, createPool, type Pool } from '../db/helpers.js';

export { RunRegistry };
export type { Pool };

export interface ApiContext {
  app: FastifyInstance;
  pool: Pool;
  runs: RunRegistry;
}

export async function startApi(loggerStream?: Writable): Promise<ApiContext> {
  const pool = createPool();
  const app = buildApp({ pool, loggerStream });
  return { app, pool, runs: new RunRegistry() };
}

export async function stopApi(ctx: ApiContext): Promise<void> {
  await ctx.app.close();
  await ctx.runs.cleanAll(ctx.pool);
  await ctx.pool.end();
}

export interface AuctionBody {
  id: string;
  test_run_id: string;
  seller_email: string;
  title: string;
  status: string;
  fee_bps: number;
  starting_price_cents: number;
  winning_bid_id: string | null;
  gross_cents: number | null;
}

export interface BidBody {
  id: string;
  auction_id: string;
  bidder_email: string;
  amount_cents: number;
}

export interface SettlementBody {
  id: string;
  auction_id: string;
  fee_bps: number;
  gross_cents: number;
  commission_cents: number;
  seller_settlement_cents: number;
}

export interface InvoiceBody {
  id: string;
  auction_id: string;
  invoice_number: string;
  gross_cents: number;
  commission_cents: number;
  seller_net_cents: number;
  invoice_total_cents: number;
}

export interface PaymentBody {
  auction_id: string;
  status: string;
  settlement: SettlementBody;
  invoice: InvoiceBody;
}

export interface ErrorBody {
  error: { code: string; message: string };
}

export function runHeaders(
  testRunId: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { 'x-test-run-id': testRunId, ...extra };
}

export async function createAuction(
  app: FastifyInstance,
  testRunId: string,
  overrides: Partial<{
    seller_email: string;
    title: string;
    starting_price_cents: number;
    fee_bps: number;
  }> = {},
): Promise<AuctionBody> {
  const res = await app.inject({
    method: 'POST',
    url: '/auctions',
    headers: runHeaders(testRunId),
    payload: {
      seller_email: 'seller@example.com',
      title: 'Synthetic auction',
      starting_price_cents: 10_000,
      fee_bps: 1_000,
      ...overrides,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as AuctionBody;
}

export async function placeBid(
  app: FastifyInstance,
  testRunId: string,
  auctionId: string,
  amountCents: number,
  bidderEmail = 'bidder@example.com',
) {
  return app.inject({
    method: 'POST',
    url: `/auctions/${auctionId}/bids`,
    headers: runHeaders(testRunId),
    payload: { bidder_email: bidderEmail, amount_cents: amountCents },
  });
}

export async function placeBidOk(
  app: FastifyInstance,
  testRunId: string,
  auctionId: string,
  amountCents: number,
  bidderEmail = 'bidder@example.com',
): Promise<BidBody> {
  const res = await placeBid(app, testRunId, auctionId, amountCents, bidderEmail);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as BidBody;
}

export async function closeAuctionRequest(
  app: FastifyInstance,
  testRunId: string,
  auctionId: string,
) {
  return app.inject({
    method: 'POST',
    url: `/auctions/${auctionId}/close`,
    headers: runHeaders(testRunId),
  });
}

export async function closeOk(
  app: FastifyInstance,
  testRunId: string,
  auctionId: string,
): Promise<AuctionBody> {
  const res = await closeAuctionRequest(app, testRunId, auctionId);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as AuctionBody;
}

export async function pay(
  app: FastifyInstance,
  testRunId: string,
  auctionId: string,
  idempotencyKey: string,
  amountCents: number,
) {
  return app.inject({
    method: 'POST',
    url: `/auctions/${auctionId}/payments`,
    headers: runHeaders(testRunId, { 'idempotency-key': idempotencyKey }),
    payload: { amount_cents: amountCents },
  });
}

export async function payOk(
  app: FastifyInstance,
  testRunId: string,
  auctionId: string,
  idempotencyKey: string,
  amountCents: number,
): Promise<PaymentBody> {
  const res = await pay(app, testRunId, auctionId, idempotencyKey, amountCents);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as PaymentBody;
}

/** Take an auction all the way to closed with a single winning bid. */
export async function closedAuction(
  app: FastifyInstance,
  testRunId: string,
  overrides: Partial<{
    starting_price_cents: number;
    fee_bps: number;
    gross_cents: number;
  }> = {},
): Promise<{ auction: AuctionBody; winningBid: BidBody }> {
  const grossCents = overrides.gross_cents ?? 15_000;
  const auction = await createAuction(app, testRunId, {
    starting_price_cents: overrides.starting_price_cents ?? 10_000,
    fee_bps: overrides.fee_bps ?? 1_000,
  });
  const winningBid = await placeBidOk(app, testRunId, auction.id, grossCents);
  await closeOk(app, testRunId, auction.id);
  return { auction, winningBid };
}
