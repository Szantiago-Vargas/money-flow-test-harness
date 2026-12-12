import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseBatch, serializeBatch } from '../../src/recon/batch.js';
import { withReadOnlyTransaction, type ReconHandler } from '../../src/recon/handler.js';
import type { ReconReport } from '../../src/recon/report.js';
import { closeAuction, insertAuction, insertBid, insertSettlement } from '../db/helpers.js';
import {
  BUCKET,
  RunRegistry,
  createPool,
  makeAdapter,
  makeHandler,
  makeSettled,
  runHandler,
  writeBatch,
  type Pool,
} from './helpers.js';
import {
  deleteInvoice,
  deleteSettlement,
  tamperAuctionGross,
  tamperInvoiceMoveCent,
  tamperSettlementMoveCent,
} from './inject.js';

let pool: Pool;
let handler: ReconHandler;
let storageRoot: string;
const runs = new RunRegistry();

beforeAll(async () => {
  pool = createPool();
  storageRoot = await mkdtemp(join(tmpdir(), 'recon-handler-'));
  handler = makeHandler(pool, storageRoot);
});

afterAll(async () => {
  await runs.cleanAll(pool);
  await pool.end();
  await rm(storageRoot, { recursive: true, force: true });
});

function codes(report: ReconReport): string[] {
  return report.discrepancies.map((d) => d.code);
}

describe('clean reconciliation', () => {
  it('settled auction with matching batch -> zero discrepancies', async () => {
    const runId = runs.make('clean');
    await makeSettled(pool, runId); // 12345 @ 678 -> commission 837
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const report = await runHandler(handler, runId, key);
    expect(report.status).toBe('clean');
    expect(report.discrepancies).toEqual([]);
    expect(report.counts).toEqual({
      batch_records: 2,
      settled_auctions: 1,
      settlements_checked: 1,
      invoices_checked: 1,
      discrepancies: 0,
    });
  });
});

describe('read-only proof (adjustment A)', () => {
  it('any write attempted inside the handler transaction mode is rejected by PostgreSQL', async () => {
    const runId = runs.make('read-only');
    const fixture = await makeSettled(pool, runId);
    await expect(
      withReadOnlyTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO settlements (test_run_id, auction_id, fee_bps, gross_cents, commission_cents, seller_settlement_cents)
           VALUES ($1, $2, 678, 12345, 837, 11508)`,
          [runId, fixture.auctionId],
        );
      }),
    ).rejects.toThrow(/read-only transaction/);
  });

  it('a duplicate settlement in the DB is impossible even directly (UNIQUE backstop)', async () => {
    const runId = runs.make('db-duplicate-impossible');
    // While the auction is still CLOSED the insert trigger passes, so the
    // UNIQUE constraint is the only thing that can reject the duplicate.
    const auctionId = await insertAuction(pool, runId, { feeBps: 678, startingPriceCents: 10_000 });
    const bidId = await insertBid(pool, runId, auctionId, 12_345);
    await closeAuction(pool, auctionId, bidId, 12_345);
    await insertSettlement(pool, runId, auctionId, {
      feeBps: 678,
      grossCents: 12_345,
      commissionCents: 837,
      sellerSettlementCents: 11_508,
    });
    await expect(
      pool.query(
        `INSERT INTO settlements (test_run_id, auction_id, fee_bps, gross_cents, commission_cents, seller_settlement_cents)
         VALUES ($1, $2, 678, 12345, 837, 11508)`,
        [runId, auctionId],
      ),
    ).rejects.toThrow(/settlements_auction_id_key/);
  });
});

describe('tamper scenarios (adjustment E)', () => {
  it('(i) 1 cent moved commission->seller in settlements ONLY: CHECKs accept it, formula check catches it', async () => {
    const runId = runs.make('tamper-settlement');
    const fixture = await makeSettled(pool, runId);
    await tamperSettlementMoveCent(pool, fixture.auctionId);
    // Batch generated AFTER the tamper mirrors the tampered DB, so the only
    // possible signal is recomputation (sum still conserves: CHECK passes).
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const report = await runHandler(handler, runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'SETTLEMENT_COMMISSION_MISMATCH',
        auction_id: fixture.auctionId,
        field: 'commission_cents',
        expected: 837,
        actual: 838,
      },
    ]);
  });

  it('(ii) 1 cent moved commission->seller_net in invoices ONLY: invoice-vs-settlement breakdown catches it', async () => {
    const runId = runs.make('tamper-invoice');
    const fixture = await makeSettled(pool, runId);
    await tamperInvoiceMoveCent(pool, fixture.auctionId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const report = await runHandler(handler, runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'INVOICE_BREAKDOWN_MISMATCH',
        auction_id: fixture.auctionId,
        field: 'commission_cents',
        expected: 837,
        actual: 838,
      },
    ]);
  });
});

describe('missing rows (merged checks 3/4/8)', () => {
  it('missing invoice only -> exactly [MISSING_INVOICE]', async () => {
    const runId = runs.make('missing-invoice');
    const fixture = await makeSettled(pool, runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);
    await deleteInvoice(pool, fixture.auctionId);

    const report = await runHandler(handler, runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'MISSING_INVOICE',
        auction_id: fixture.auctionId,
        field: 'invoice',
        expected: 1,
        actual: 0,
      },
    ]);
  });

  it('missing settlement only -> exactly [MISSING_SETTLEMENT] with no cascade (batch record exists but DB row gone)', async () => {
    const runId = runs.make('missing-settlement');
    const fixture = await makeSettled(pool, runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);
    await deleteSettlement(pool, fixture.auctionId);

    const report = await runHandler(handler, runId, key);
    // Root-cause de-duplication: no batch-vs-DB mismatch and no
    // invoice-breakdown cascade for the same missing settlement.
    expect(report.discrepancies).toEqual([
      {
        code: 'MISSING_SETTLEMENT',
        auction_id: fixture.auctionId,
        field: 'settlement',
        expected: 1,
        actual: 0,
      },
    ]);
  });

  it('missing both -> exactly [MISSING_INVOICE, MISSING_SETTLEMENT] (individual codes, never combined)', async () => {
    const runId = runs.make('missing-both');
    const fixture = await makeSettled(pool, runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);
    await deleteSettlement(pool, fixture.auctionId);
    await deleteInvoice(pool, fixture.auctionId);

    const report = await runHandler(handler, runId, key);
    expect(codes(report)).toEqual(['MISSING_INVOICE', 'MISSING_SETTLEMENT']);
    expect(report.discrepancies).toHaveLength(2);
  });
});

describe('batch-side discrepancies', () => {
  it('duplicate settlement line in the batch -> [DUPLICATE_SETTLEMENT_RECORD] expected 1 actual 2', async () => {
    const runId = runs.make('dup-batch');
    const fixture = await makeSettled(pool, runId);
    const adapter = makeAdapter(storageRoot);
    const key = await writeBatch(pool, adapter, runId);
    const text = (await adapter.get(BUCKET, key))!;
    const records = parseBatch(text);
    const settlementLine = text.split('\n').find((l) => l.includes('"record_type":"settlement"'))!;
    await adapter.put(BUCKET, key, `${text}${settlementLine}\n`);
    expect(parseBatch((await adapter.get(BUCKET, key))!).length).toBe(records.length + 1);

    const report = await runHandler(handler, runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'DUPLICATE_SETTLEMENT_RECORD',
        auction_id: fixture.auctionId,
        field: 'settlement_count',
        expected: 1,
        actual: 2,
      },
    ]);
  });

  it('batch amount differs by 1 cent from DB -> [BATCH_VS_DB_MISMATCH gross_cents expected DB actual batch]', async () => {
    const runId = runs.make('batch-amount-off');
    const fixture = await makeSettled(pool, runId);
    const adapter = makeAdapter(storageRoot);
    const key = await writeBatch(pool, adapter, runId);
    const records = parseBatch((await adapter.get(BUCKET, key))!);
    const tampered = records.map((r) =>
      r.record_type === 'settlement' ? { ...r, gross_cents: r.gross_cents + 1 } : r,
    );
    await adapter.put(BUCKET, key, serializeBatch(tampered));

    const report = await runHandler(handler, runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'BATCH_VS_DB_MISMATCH',
        auction_id: fixture.auctionId,
        field: 'gross_cents',
        expected: 12_345,
        actual: 12_346,
      },
    ]);
  });

  it('batch invoice_total differs by 1 cent -> [BATCH_VS_DB_MISMATCH invoice_total_cents]', async () => {
    const runId = runs.make('batch-invoice-total-off');
    const fixture = await makeSettled(pool, runId);
    const adapter = makeAdapter(storageRoot);
    const key = await writeBatch(pool, adapter, runId);
    const records = parseBatch((await adapter.get(BUCKET, key))!);
    const tampered = records.map((r) =>
      r.record_type === 'invoice' ? { ...r, invoice_total_cents: r.invoice_total_cents + 1 } : r,
    );
    await adapter.put(BUCKET, key, serializeBatch(tampered));

    const report = await runHandler(handler, runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'BATCH_VS_DB_MISMATCH',
        auction_id: fixture.auctionId,
        field: 'invoice_total_cents',
        expected: 12_345,
        actual: 12_346,
      },
    ]);
  });
});

describe('auction gross vs winning bid', () => {
  it('auctions.gross_cents tampered +1 -> exactly [AUCTION_GROSS_VS_WINNING_BID_MISMATCH]', async () => {
    const runId = runs.make('gross-vs-bid');
    const fixture = await makeSettled(pool, runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);
    await tamperAuctionGross(pool, fixture.auctionId, +1);

    const report = await runHandler(handler, runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'AUCTION_GROSS_VS_WINNING_BID_MISMATCH',
        auction_id: fixture.auctionId,
        field: 'gross_cents',
        expected: 12_345,
        actual: 12_346,
      },
    ]);
  });
});

describe('isolation, determinism and logs', () => {
  it('parallel runs with different injected discrepancies never see each other (adjustment B)', async () => {
    const runA = runs.make('iso-a');
    const runB = runs.make('iso-b');
    const fixtureA = await makeSettled(pool, runA);
    const fixtureB = await makeSettled(pool, runB);
    const adapter = makeAdapter(storageRoot);

    await tamperSettlementMoveCent(pool, fixtureA.auctionId);
    const keyA = await writeBatch(pool, adapter, runA);

    const keyB = await writeBatch(pool, adapter, runB);
    await deleteInvoice(pool, fixtureB.auctionId);

    const [reportA, reportB] = await Promise.all([
      runHandler(handler, runA, keyA),
      runHandler(handler, runB, keyB),
    ]);

    expect(reportA.test_run_id).toBe(runA);
    expect(codes(reportA)).toEqual(['SETTLEMENT_COMMISSION_MISMATCH']);
    expect(reportB.test_run_id).toBe(runB);
    expect(codes(reportB)).toEqual(['MISSING_INVOICE']);
  });

  it('running the handler twice on the same batch yields a byte-identical report (adjustment D)', async () => {
    const runId = runs.make('deterministic');
    const fixture = await makeSettled(pool, runId);
    await tamperInvoiceMoveCent(pool, fixture.auctionId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const first = await runHandler(handler, runId, key);
    const second = await runHandler(handler, runId, key);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.discrepancies).toHaveLength(1);
  });

  it('emits reconciliation.started/discrepancy/completed JSON lines with API-style fields', async () => {
    const runId = runs.make('logs');
    const fixture = await makeSettled(pool, runId);
    await tamperSettlementMoveCent(pool, fixture.auctionId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const logs: string[] = [];
    const report = await runHandler(handler, runId, key, logs);
    expect(report.discrepancies).toHaveLength(1);

    const parsed = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const events = parsed.map((l) => l.event);
    expect(events).toEqual([
      'reconciliation.started',
      'reconciliation.discrepancy',
      'reconciliation.completed',
    ]);
    for (const line of parsed) {
      expect(line.test_run_id).toBe(runId);
      expect(line.request_id).toBe('recon-test-request');
    }
    const discrepancy = parsed[1]!;
    expect(discrepancy.code).toBe('SETTLEMENT_COMMISSION_MISMATCH');
    expect(discrepancy.auction_id).toBe(fixture.auctionId);
    expect(discrepancy.commission_cents).toBe(838);
    expect(discrepancy.expected_cents).toBe(837);
    const completed = parsed[2]!;
    expect(completed.discrepancies).toBe(1);
    expect(completed.batch_records).toBe(2);
  });
});
