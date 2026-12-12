import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunRegistry, createPool, insertAuction, insertBid, type Pool } from './helpers.js';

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
 * Poll pg_stat_activity until the bidder backend — identified by its own
 * pid, captured via pg_backend_pid() on connection B — is observed waiting
 * on a lock. Deterministic: we wait for an observable database state (with
 * a hard timeout), never for a guessed duration. No sleeps-and-hope.
 */
async function waitForBidderBlocked(bidderPid: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const result = await pool.query<{ wait_event_type: string | null }>(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
      [bidderPid],
    );
    if (result.rows[0]?.wait_event_type === 'Lock') {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error('bidder connection was never observed blocked on a lock');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('bid vs close race (migration 003)', () => {
  it('blocks a bid inserted while the close is uncommitted, then rejects it after commit', async () => {
    const runId = runs.make('bid-close-race');
    const auctionId = await insertAuction(pool, runId);
    const firstBidId = await insertBid(pool, runId, auctionId, 15_000);
    expect(firstBidId).toBeDefined();

    const closer = await pool.connect();
    const bidder = await pool.connect();
    try {
      await closer.query(`SET application_name = 'harness-closer'`);
      await bidder.query(`SET application_name = 'harness-bidder'`);
      await bidder.query(`SET lock_timeout = '10s'`);
      const pidResult = await bidder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const bidderPid = pidResult.rows[0]!.pid;

      // Connection A: close the auction inside a transaction, leave it open.
      await closer.query('BEGIN');
      await closer.query(
        `UPDATE auctions SET status = 'closed', winning_bid_id = $2, gross_cents = 15000 WHERE id = $1`,
        [auctionId, firstBidId],
      );

      // Connection B: insert a bid. With FOR SHARE in guard_bid_insert it
      // must block on A's row lock and stay blocked while A is uncommitted.
      let outcome: { ok: true } | { ok: false; error: Error } | undefined;
      const bidSettled = bidder
        .query(
          `INSERT INTO bids (test_run_id, auction_id, bidder_email, amount_cents)
           VALUES ($1, $2, 'bidder@example.com', 16000)`,
          [runId, auctionId],
        )
        .then(
          () => {
            outcome = { ok: true };
          },
          (error: unknown) => {
            outcome = { ok: false, error: error as Error };
          },
        );

      await waitForBidderBlocked(bidderPid);
      expect(outcome).toBeUndefined(); // still blocked, nothing decided yet

      await closer.query('COMMIT');
      await bidSettled;

      // After the close commits, the bid is rejected against the closed row.
      expect(outcome).toMatchObject({ ok: false });
      expect((outcome as { error: Error }).error.message).toMatch(
        /is not open \(status = closed\)/,
      );

      // And no second bid row landed.
      const count = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM bids WHERE auction_id = $1',
        [auctionId],
      );
      expect(count.rows[0]!.n).toBe(1);
    } finally {
      await closer.query('ROLLBACK').catch(() => undefined);
      await bidder.query('ROLLBACK').catch(() => undefined);
      // The clients go back to the pool: reset session state (lock_timeout,
      // application_name) so it cannot leak into unrelated tests.
      await closer.query('DISCARD ALL').catch(() => undefined);
      await bidder.query('DISCARD ALL').catch(() => undefined);
      closer.release();
      bidder.release();
    }
  });
});
