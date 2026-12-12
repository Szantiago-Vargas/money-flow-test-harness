import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mapDbError } from '../../src/api/errors.js';
import {
  closeOk,
  createAuction,
  pay,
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

describe('error mapping never leaks SQL', () => {
  it('maps settlements_auction_id_key to a sanitized 409 SETTLEMENT_CONFLICT', () => {
    const raw = {
      code: '23505',
      constraint: 'settlements_auction_id_key',
      message:
        'duplicate key value violates unique constraint "settlements_auction_id_key" INSERT INTO settlements ...',
    };
    const mapped = mapDbError(raw);
    expect(mapped.statusCode).toBe(409);
    expect(mapped.code).toBe('SETTLEMENT_CONFLICT');
    const body = JSON.stringify(mapped.toBody());
    expect(body).not.toContain('settlements_auction_id_key');
    expect(body).not.toContain('duplicate key');
    expect(body).not.toContain('INSERT');
  });

  it('maps an unknown DB error to a sanitized 500 INTERNAL_ERROR', () => {
    const mapped = mapDbError({
      code: 'XX000',
      message: 'SELECT * FROM settlements WHERE ... exploded',
    });
    expect(mapped.statusCode).toBe(500);
    expect(mapped.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(mapped.toBody())).not.toContain('SELECT');
  });

  it('schema validation failures are 400 VALIDATION_ERROR with a stable shape', async () => {
    const runId = ctx.runs.make('err-validation');
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/auctions',
      headers: { 'x-test-run-id': runId },
      payload: {
        seller_email: 'seller@example.com',
        title: 'x',
        starting_price_cents: -5,
        fee_bps: 100,
      },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('Request validation failed');
  });
});

describe('DB defense in depth (bypassing the API still fails)', () => {
  it('direct SQL bid on a closed auction and settlement on an open auction are rejected by triggers', async () => {
    const runId = ctx.runs.make('defense-in-depth');
    const auction = await createAuction(ctx.app, runId);
    await placeBidOk(ctx.app, runId, auction.id, 15_000);

    // Settlement while still OPEN: the 003 trigger must reject it even
    // though no API code is involved.
    await expect(
      ctx.pool.query(
        `INSERT INTO settlements (test_run_id, auction_id, fee_bps, gross_cents, commission_cents, seller_settlement_cents)
         VALUES ($1, $2, 1000, 15000, 1500, 13500)`,
        [runId, auction.id],
      ),
    ).rejects.toThrow(/requires auction .* to be closed \(status = open\)/);

    await closeOk(ctx.app, runId, auction.id);

    // Bid on CLOSED via raw SQL: the bids_open_only trigger must reject it
    // even though the API check was bypassed entirely.
    await expect(
      ctx.pool.query(
        `INSERT INTO bids (test_run_id, auction_id, bidder_email, amount_cents)
         VALUES ($1, $2, 'bidder@example.com', 16000)`,
        [runId, auction.id],
      ),
    ).rejects.toThrow(/is not open \(status = closed\)/);
  });
});

class CollectingStream extends Writable {
  chunks: string[] = [];

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: () => void): void {
    this.chunks.push(chunk.toString());
    callback();
  }

  lines(): Array<Record<string, unknown>> {
    return this.chunks
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

describe('structured business logs (CloudWatch-style shape)', () => {
  it('emits auction.created, payment.settled and payment.replayed with the structured fields', async () => {
    const stream = new CollectingStream();
    const logCtx = await startApi(stream);
    try {
      const runId = logCtx.runs.make('logs');
      const auction = await createAuction(logCtx.app, runId, {
        starting_price_cents: 10_000,
        fee_bps: 1_000,
      });
      await placeBidOk(logCtx.app, runId, auction.id, 15_000);
      await closeOk(logCtx.app, runId, auction.id);
      const first = await pay(logCtx.app, runId, auction.id, 'log-key', 15_000);
      expect(first.statusCode).toBe(201);
      const replay = await pay(logCtx.app, runId, auction.id, 'log-key', 15_000);
      expect(replay.statusCode).toBe(200);

      const lines = stream.lines();
      const byEvent = (event: string) => lines.find((l) => l.event === event);

      const created = byEvent('auction.created')!;
      expect(created.test_run_id).toBe(runId);
      expect(created.auction_id).toBe(auction.id);
      expect(typeof created.request_id).toBe('string');
      expect(created.starting_price_cents).toBe(10_000);
      expect(created.fee_bps).toBe(1_000);

      const settled = byEvent('payment.settled')!;
      expect(settled.test_run_id).toBe(runId);
      expect(settled.auction_id).toBe(auction.id);
      expect(typeof settled.request_id).toBe('string');
      expect(settled.gross_cents).toBe(15_000);
      expect(settled.commission_cents).toBe(1_500);
      expect(settled.seller_settlement_cents).toBe(13_500);

      const replayed = byEvent('payment.replayed')!;
      expect(replayed.test_run_id).toBe(runId);
      expect(replayed.auction_id).toBe(auction.id);
      expect(typeof replayed.request_id).toBe('string');
      expect(replayed.gross_cents).toBe(15_000);
      expect(replayed.commission_cents).toBe(1_500);
    } finally {
      await stopApi(logCtx);
    }
  });
});
