import type { Pool } from '../db/helpers.js';

/**
 * TEST-ONLY discrepancy injection helpers. These live under tests/ only
 * (never in src/): they use the privileged-write escape hatch
 * (`app.allow_privileged_write`, SET LOCAL in a transaction) to do the
 * things the API/DB normally forbid — tampering DB rows one cent at a
 * time in ways the CHECKs still accept, or deleting append-only rows.
 * Each scenario runs under its own test_run_id.
 */
async function privileged(
  pool: Pool,
  fn: (client: import('pg').PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.allow_privileged_write', 'on', true)`);
    await fn(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Move 1 cent commission -> seller in settlements ONLY (sum unchanged). */
export async function tamperSettlementMoveCent(pool: Pool, auctionId: string): Promise<void> {
  await privileged(pool, async (client) => {
    await client.query(
      `UPDATE settlements
       SET commission_cents = commission_cents + 1,
           seller_settlement_cents = seller_settlement_cents - 1
       WHERE auction_id = $1`,
      [auctionId],
    );
  });
}

/** Move 1 cent commission -> seller_net in invoices ONLY (sum unchanged). */
export async function tamperInvoiceMoveCent(pool: Pool, auctionId: string): Promise<void> {
  await privileged(pool, async (client) => {
    await client.query(
      `UPDATE invoices
       SET commission_cents = commission_cents + 1,
           seller_net_cents = seller_net_cents - 1
       WHERE auction_id = $1`,
      [auctionId],
    );
  });
}

export async function deleteSettlement(pool: Pool, auctionId: string): Promise<void> {
  await privileged(pool, async (client) => {
    await client.query('DELETE FROM settlements WHERE auction_id = $1', [auctionId]);
  });
}

export async function deleteInvoice(pool: Pool, auctionId: string): Promise<void> {
  await privileged(pool, async (client) => {
    await client.query('DELETE FROM invoices WHERE auction_id = $1', [auctionId]);
  });
}

/** Change auctions.gross_cents by delta (winner amount no longer matches). */
export async function tamperAuctionGross(
  pool: Pool,
  auctionId: string,
  delta: number,
): Promise<void> {
  await privileged(pool, async (client) => {
    await client.query('UPDATE auctions SET gross_cents = gross_cents + $2 WHERE id = $1', [
      auctionId,
      delta,
    ]);
  });
}
