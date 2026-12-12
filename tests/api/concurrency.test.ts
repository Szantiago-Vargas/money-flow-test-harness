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
  type PaymentBody,
} from './helpers.js';

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await stopApi(ctx);
});

async function auctionWithBid(
  runId: string,
  grossCents = 15_000,
): Promise<{ auctionId: string; grossCents: number }> {
  const auction = await createAuction(ctx.app, runId);
  await placeBidOk(ctx.app, runId, auction.id, grossCents);
  return { auctionId: auction.id, grossCents };
}

async function closedWithBid(runId: string): Promise<{ auctionId: string; grossCents: number }> {
  const { auctionId, grossCents } = await auctionWithBid(runId);
  await closeAuctionRequest(ctx.app, runId, auctionId);
  return { auctionId, grossCents };
}

async function counts(auctionId: string): Promise<{ settlements: number; invoices: number }> {
  const settlements = await ctx.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM settlements WHERE auction_id = $1',
    [auctionId],
  );
  const invoices = await ctx.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM invoices WHERE auction_id = $1',
    [auctionId],
  );
  return { settlements: settlements.rows[0]!.n, invoices: invoices.rows[0]!.n };
}

describe('payment concurrency', () => {
  it('(a) 10 simultaneous identical payments (same key) -> 1 settlement, 1 invoice, all succeed with the same body', async () => {
    const runId = ctx.runs.make('conc-same-key');
    const { auctionId, grossCents } = await closedWithBid(runId);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => pay(ctx.app, runId, auctionId, 'conc-key', grossCents)),
    );

    const created = responses.filter((r) => r.statusCode === 201);
    const replays = responses.filter((r) => r.statusCode === 200);
    expect(created).toHaveLength(1);
    expect(replays).toHaveLength(9);
    for (const replay of replays) {
      expect(replay.headers['idempotent-replay']).toBe('true');
    }
    const bodies = responses.map((r) => r.json() as PaymentBody);
    for (const body of bodies) {
      expect(body).toEqual(bodies[0]);
    }
    expect(await counts(auctionId)).toEqual({ settlements: 1, invoices: 1 });
  });

  it('(b) simultaneous payments with DIFFERENT keys -> exactly one wins; losers get exactly 409 ALREADY_SETTLED, never 500/raw codes', async () => {
    const runId = ctx.runs.make('conc-diff-keys');
    const { auctionId, grossCents } = await closedWithBid(runId);

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        pay(ctx.app, runId, auctionId, `diff-key-${i}`, grossCents),
      ),
    );

    const winners = responses.filter((r) => r.statusCode === 201);
    const losers = responses.filter((r) => r.statusCode !== 201);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(4);
    for (const loser of losers) {
      expect(loser.statusCode).toBe(409);
      const code = (loser.json() as ErrorBody).error.code;
      expect(code).toBe('ALREADY_SETTLED');
      expect(loser.body).not.toContain('settlements_auction_id_key');
      expect(loser.body).not.toContain('duplicate key');
    }
    expect(await counts(auctionId)).toEqual({ settlements: 1, invoices: 1 });
  });
});

describe('payment row lock (deterministic)', () => {
  it('payment waits on SELECT ... FOR UPDATE when the auction row is locked elsewhere', async () => {
    const runId = ctx.runs.make('conc-payment-lock');
    const { auctionId, grossCents } = await closedWithBid(runId);

    const locker = await ctx.pool.connect();
    let paymentOutcome: { statusCode: number } | undefined;
    let paymentError: unknown;
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM auctions WHERE id = $1 FOR UPDATE', [auctionId]);

      const paymentSettled = pay(ctx.app, runId, auctionId, 'lock-wait-key', grossCents).then(
        (res) => {
          paymentOutcome = res;
        },
        (error: unknown) => {
          paymentError = error;
        },
      );

      // Poll pg_stat_activity until a backend is observed waiting on a lock
      // running the auction SELECT ... FOR UPDATE. The locker holds its
      // transaction open until we observe this, so the window cannot be
      // missed: deterministic, no sleeps-and-hope (10 ms poll interval,
      // hard deadline only as a failure bound).
      const deadline = Date.now() + 10_000;
      let observed = false;
      while (!observed && Date.now() < deadline) {
        const waiting = await ctx.pool.query(
          `SELECT pid FROM pg_stat_activity
           WHERE wait_event_type = 'Lock'
             AND pid <> pg_backend_pid()
             AND query ILIKE '%FROM auctions%'
             AND query ILIKE '%FOR UPDATE%'`,
        );
        observed = waiting.rows.length > 0;
        if (!observed) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      expect(observed).toBe(true);
      expect(paymentOutcome).toBeUndefined();
      expect(paymentError).toBeUndefined();

      await locker.query('ROLLBACK');
      await paymentSettled;
      expect(paymentError).toBeUndefined();
      expect(paymentOutcome!.statusCode).toBe(201);
      expect(await counts(auctionId)).toEqual({ settlements: 1, invoices: 1 });
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.query('DISCARD ALL').catch(() => undefined);
      locker.release();
    }
  });
});

describe('bid concurrency', () => {
  it('(c) simultaneous bids with the same amount -> exactly one accepted (201), the rest 422 BID_NOT_HIGHER', async () => {
    const runId = ctx.runs.make('conc-bids');
    const auction = await createAuction(ctx.app, runId);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => placeBid(ctx.app, runId, auction.id, 15_000)),
    );

    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const rejected = responses.filter((r) => r.statusCode === 422);
    expect(rejected).toHaveLength(4);
    for (const res of rejected) {
      expect((res.json() as ErrorBody).error.code).toBe('BID_NOT_HIGHER');
    }
    const bids = await ctx.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM bids WHERE auction_id = $1',
      [auction.id],
    );
    expect(bids.rows[0]!.n).toBe(1);
  });

  it('(d) bid racing close -> consistent final state: never a bid recorded against a closed auction it lost to', async () => {
    const runId = ctx.runs.make('conc-bid-close');
    const auction = await createAuction(ctx.app, runId, { starting_price_cents: 10_000 });

    const [bidRes, closeRes] = await Promise.all([
      placeBid(ctx.app, runId, auction.id, 15_000),
      closeAuctionRequest(ctx.app, runId, auction.id),
    ]);

    const state = await ctx.pool.query<{
      status: string;
      winning_bid_id: string | null;
      gross_cents: number | null;
    }>('SELECT status, winning_bid_id, gross_cents FROM auctions WHERE id = $1', [auction.id]);
    const bids = await ctx.pool.query<{ id: string; amount_cents: number }>(
      'SELECT id, amount_cents FROM bids WHERE auction_id = $1',
      [auction.id],
    );

    if (state.rows[0]!.status === 'closed') {
      // The bid landed first and the close picked it up.
      expect(bidRes.statusCode).toBe(201);
      expect(closeRes.statusCode).toBe(200);
      expect(bids.rows).toHaveLength(1);
      expect(state.rows[0]!.winning_bid_id).toBe(bids.rows[0]!.id);
      expect(state.rows[0]!.gross_cents).toBe(15_000);
    } else {
      // The close won the lock first (no bids yet -> 409 NO_BIDS) and the
      // bid then landed on the still-open auction. Either way the DB never
      // contains a bid that was accepted after the auction closed.
      expect(state.rows[0]!.status).toBe('open');
      expect(closeRes.statusCode).toBe(409);
      expect((closeRes.json() as ErrorBody).error.code).toBe('NO_BIDS');
      expect(bidRes.statusCode).toBe(201);
      expect(bids.rows).toHaveLength(1);
      expect(state.rows[0]!.winning_bid_id).toBeNull();
    }
  });
});
