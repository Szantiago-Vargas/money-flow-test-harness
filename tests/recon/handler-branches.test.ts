import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calcInvoice, calcSettlement } from '../../src/money/money.js';
import { parseBatch, serializeBatch, type BatchRecord } from '../../src/recon/batch.js';
import { createReconHandler } from '../../src/recon/handler.js';
import type { ReconReport } from '../../src/recon/report.js';
import {
  closeAuction,
  insertAuction,
  insertBid,
  insertInvoice,
  insertSettlement,
} from '../db/helpers.js';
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
import { deleteInvoice, deleteSettlement } from './inject.js';

let pool: Pool;
let storageRoot: string;
const runs = new RunRegistry();

beforeAll(async () => {
  pool = createPool();
  storageRoot = await mkdtemp(join(tmpdir(), 'recon-branches-'));
});

afterAll(async () => {
  await runs.cleanAll(pool);
  await pool.end();
  await rm(storageRoot, { recursive: true, force: true });
});

function codes(report: ReconReport): string[] {
  return report.discrepancies.map((d) => d.code);
}

describe('handler read-only observability (A1)', () => {
  it('every query the handler itself issues runs inside a read-only transaction', async () => {
    const runId = runs.make('handler-readonly-observable');
    await makeSettled(pool, runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    interface RecordedQuery {
      sql: string;
      readOnly: string;
    }
    const records: RecordedQuery[] = [];
    const realPool = pool;
    const observablePool = {
      connect: async () => {
        const client = await realPool.connect();
        const original = client.query.bind(client);
        client.query = (async (...args: unknown[]) => {
          const sqlArg = args[0];
          const sql =
            typeof sqlArg === 'string' ? sqlArg : String((sqlArg as { text: string }).text);
          const result = await (original as (...a: unknown[]) => Promise<unknown>)(...args);
          let readOnly = 'unknown';
          try {
            const show = (await original('SHOW transaction_read_only')) as {
              rows: Array<{ transaction_read_only: string }>;
            };
            readOnly = show.rows[0]?.transaction_read_only ?? 'unknown';
          } catch {
            readOnly = 'error';
          }
          records.push({ sql: sql.trim(), readOnly });
          return result;
        }) as typeof client.query;
        return client;
      },
      query: async (...args: unknown[]) => {
        const sqlArg = args[0];
        const sql =
          typeof sqlArg === 'string' ? sqlArg : String((sqlArg as { text?: string })?.text ?? '');
        records.push({ sql: sql.trim(), readOnly: 'no-transaction' });
        return (realPool.query as (...a: unknown[]) => Promise<unknown>)(...args);
      },
    } as unknown as Pool;

    const handler = createReconHandler({ pool: observablePool, storage: makeAdapter(storageRoot) });
    const report = await runHandler(handler, runId, key);
    expect(report.status).toBe('clean');

    const dataQueries = records.filter((r) => /^SELECT\b/i.test(r.sql));
    expect(dataQueries.length).toBeGreaterThanOrEqual(4); // auctions/settlements/invoices/bids
    for (const query of dataQueries) {
      expect(query.readOnly).toBe('on');
    }
    expect(records.some((r) => r.readOnly === 'no-transaction')).toBe(false);
  });
});

describe('duplicate invoice record in batch', () => {
  it('duplicate invoice line -> exactly [DUPLICATE_INVOICE_RECORD]', async () => {
    const runId = runs.make('dup-invoice-batch');
    const fixture = await makeSettled(pool, runId);
    const adapter = makeAdapter(storageRoot);
    const key = await writeBatch(pool, adapter, runId);
    const text = (await adapter.get(BUCKET, key))!;
    const invoiceLine = text.split('\n').find((l) => l.includes('"record_type":"invoice"'))!;
    await adapter.put(BUCKET, key, `${text}${invoiceLine}\n`);

    const report = await runHandler(makeHandler(pool, storageRoot), runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'DUPLICATE_INVOICE_RECORD',
        auction_id: fixture.auctionId,
        field: 'invoice_count',
        expected: 1,
        actual: 2,
      },
    ]);
  });
});

describe('batch-vs-DB every field', () => {
  const FIELD_CASES: Array<{
    label: string;
    recordType: 'settlement' | 'invoice';
    field: string;
    tamper: (record: BatchRecord) => BatchRecord;
    expected: (fixture: Awaited<ReturnType<typeof makeSettled>>) => number | string;
    actual: (fixture: Awaited<ReturnType<typeof makeSettled>>) => number | string;
  }> = [
    {
      label: 'settlement fee_bps',
      recordType: 'settlement',
      field: 'fee_bps',
      tamper: (r) => ({
        ...(r as Extract<BatchRecord, { record_type: 'settlement' }>),
        fee_bps: 679,
      }),
      expected: () => 678,
      actual: () => 679,
    },
    {
      label: 'settlement commission_cents',
      recordType: 'settlement',
      field: 'commission_cents',
      tamper: (r) => ({
        ...(r as Extract<BatchRecord, { record_type: 'settlement' }>),
        commission_cents:
          (r as Extract<BatchRecord, { record_type: 'settlement' }>).commission_cents + 1,
      }),
      expected: () => 837,
      actual: () => 838,
    },
    {
      label: 'settlement seller_settlement_cents',
      recordType: 'settlement',
      field: 'seller_settlement_cents',
      tamper: (r) => ({
        ...(r as Extract<BatchRecord, { record_type: 'settlement' }>),
        seller_settlement_cents:
          (r as Extract<BatchRecord, { record_type: 'settlement' }>).seller_settlement_cents - 1,
      }),
      expected: () => 11_508,
      actual: () => 11_507,
    },
    {
      label: 'invoice invoice_number',
      recordType: 'invoice',
      field: 'invoice_number',
      tamper: (r) => ({
        ...(r as Extract<BatchRecord, { record_type: 'invoice' }>),
        invoice_number: 'INV-tampered',
      }),
      expected: (f) => `INV-${f.auctionId}`,
      actual: () => 'INV-tampered',
    },
    {
      label: 'invoice gross_cents',
      recordType: 'invoice',
      field: 'gross_cents',
      tamper: (r) => ({
        ...(r as Extract<BatchRecord, { record_type: 'invoice' }>),
        gross_cents: (r as Extract<BatchRecord, { record_type: 'invoice' }>).gross_cents + 1,
      }),
      expected: () => 12_345,
      actual: () => 12_346,
    },
    {
      label: 'invoice commission_cents',
      recordType: 'invoice',
      field: 'commission_cents',
      tamper: (r) => ({
        ...(r as Extract<BatchRecord, { record_type: 'invoice' }>),
        commission_cents:
          (r as Extract<BatchRecord, { record_type: 'invoice' }>).commission_cents + 1,
      }),
      expected: () => 837,
      actual: () => 838,
    },
    {
      label: 'invoice seller_net_cents',
      recordType: 'invoice',
      field: 'seller_net_cents',
      tamper: (r) => ({
        ...(r as Extract<BatchRecord, { record_type: 'invoice' }>),
        seller_net_cents:
          (r as Extract<BatchRecord, { record_type: 'invoice' }>).seller_net_cents - 1,
      }),
      expected: () => 11_508,
      actual: () => 11_507,
    },
  ];

  it.each(FIELD_CASES)(
    'batch $label differs -> exactly one BATCH_VS_DB_MISMATCH on that field',
    async (testCase) => {
      const runId = runs.make(`batch-field-${testCase.field}`);
      const fixture = await makeSettled(pool, runId);
      const adapter = makeAdapter(storageRoot);
      const key = await writeBatch(pool, adapter, runId);
      const records = parseBatch((await adapter.get(BUCKET, key))!);
      const tampered = records.map((r) =>
        r.record_type === testCase.recordType ? testCase.tamper(r) : r,
      );
      await adapter.put(BUCKET, key, serializeBatch(tampered));

      const report = await runHandler(makeHandler(pool, storageRoot), runId, key);
      expect(report.discrepancies).toEqual([
        {
          code: 'BATCH_VS_DB_MISMATCH',
          auction_id: fixture.auctionId,
          field: testCase.field,
          expected: testCase.expected(fixture),
          actual: testCase.actual(fixture),
        },
      ]);
    },
  );
});

describe('batch references an auction this run does not have', () => {
  it('unknown auction id in batch -> exactly one BATCH_VS_DB_MISMATCH on auction_id', async () => {
    const runId = runs.make('batch-unknown-auction');
    await makeSettled(pool, runId);
    const adapter = makeAdapter(storageRoot);
    const key = await writeBatch(pool, adapter, runId);
    const records = parseBatch((await adapter.get(BUCKET, key))!);
    const fakeId = '00000000-0000-4000-8000-00000000dead';
    const withFake: BatchRecord[] = [
      ...records,
      {
        record_type: 'settlement',
        auction_id: fakeId,
        fee_bps: 678,
        gross_cents: 12_345,
        commission_cents: 837,
        seller_settlement_cents: 11_508,
      },
    ];
    await adapter.put(BUCKET, key, serializeBatch(withFake));

    const report = await runHandler(makeHandler(pool, storageRoot), runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'BATCH_VS_DB_MISMATCH',
        auction_id: fakeId,
        field: 'auction_id',
        expected: 'present in DB',
        actual: 'missing',
      },
    ]);
  });

  it("run B's batch evaluated under run A's id -> exactly the missing-auction discrepancy for B's auction", async () => {
    const runA = runs.make('cross-batch-a');
    const runB = runs.make('cross-batch-b');
    await makeSettled(pool, runA);
    const fixtureB = await makeSettled(pool, runB);
    const adapter = makeAdapter(storageRoot);
    const keyB = await writeBatch(pool, adapter, runB);

    const report = await runHandler(makeHandler(pool, storageRoot), runA, keyB);
    expect(report.test_run_id).toBe(runA);
    expect(report.discrepancies).toEqual([
      {
        code: 'BATCH_VS_DB_MISMATCH',
        auction_id: fixtureB.auctionId,
        field: 'auction_id',
        expected: 'present in DB',
        actual: 'missing',
      },
    ]);
  });
});

describe('batch records for a CLOSED (not settled) auction', () => {
  async function closedWithRows(runId: string) {
    const auctionId = await insertAuction(pool, runId, { feeBps: 678, startingPriceCents: 10_000 });
    const bidId = await insertBid(pool, runId, auctionId, 12_345);
    await closeAuction(pool, auctionId, bidId, 12_345);
    const settlement = calcSettlement(12_345, 678);
    const invoice = calcInvoice(12_345, 678);
    await insertSettlement(pool, runId, auctionId, {
      feeBps: 678,
      grossCents: settlement.grossCents,
      commissionCents: settlement.commissionCents,
      sellerSettlementCents: settlement.sellerSettlementCents,
    });
    await insertInvoice(pool, runId, auctionId, {
      invoiceNumber: `INV-${auctionId}`,
      grossCents: invoice.grossCents,
      commissionCents: invoice.commissionCents,
      sellerNetCents: invoice.sellerNetCents,
      invoiceTotalCents: invoice.invoiceTotalCents,
    });
    return { auctionId, bidId };
  }

  it('closed auction WITH db settlement+invoice rows and matching batch -> clean (settled_auctions=0)', async () => {
    const runId = runs.make('closed-with-rows');
    await closedWithRows(runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const report = await runHandler(makeHandler(pool, storageRoot), runId, key);
    expect(report.status).toBe('clean');
    expect(report.discrepancies).toEqual([]);
    expect(report.counts.settled_auctions).toBe(0);
    expect(report.counts.settlements_checked).toBe(1);
    expect(report.counts.invoices_checked).toBe(1);
  });

  it('closed auction whose batch claims rows the DB no longer has -> exactly two presence mismatches', async () => {
    const runId = runs.make('closed-batch-only');
    const { auctionId } = await closedWithRows(runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);
    await deleteSettlement(pool, auctionId);
    await deleteInvoice(pool, auctionId);

    const report = await runHandler(makeHandler(pool, storageRoot), runId, key);
    expect(report.discrepancies).toEqual([
      {
        code: 'BATCH_VS_DB_MISMATCH',
        auction_id: auctionId,
        field: 'invoice',
        expected: 'present in DB',
        actual: 'missing',
      },
      {
        code: 'BATCH_VS_DB_MISMATCH',
        auction_id: auctionId,
        field: 'settlement',
        expected: 'present in DB',
        actual: 'missing',
      },
    ]);
  });
});

describe('INVOICE_TOTAL_MISMATCH via stub pool (DB CHECK makes it unreachable in real Postgres)', () => {
  it('a DB invoice row whose total != gross emits exactly INVOICE_TOTAL_MISMATCH', async () => {
    const runId = runs.make('stub-invoice-total');
    const auctionId = '00000000-0000-4000-8000-0000000000aa';
    const bidId = '00000000-0000-4000-8000-0000000000bb';
    const settlementRow = {
      auction_id: auctionId,
      fee_bps: 678,
      gross_cents: 12_345,
      commission_cents: 837,
      seller_settlement_cents: 11_508,
    };
    const invoiceRow = {
      auction_id: auctionId,
      invoice_number: `INV-${auctionId}`,
      gross_cents: 12_345,
      commission_cents: 837,
      seller_net_cents: 11_508,
      invoice_total_cents: 12_346, // the CHECK would never allow this row in real Postgres
    };
    const fakeClient = {
      query: async (sql: string) => {
        if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) return { rows: [] };
        if (sql.includes('FROM auctions')) {
          return {
            rows: [
              { id: auctionId, status: 'settled', winning_bid_id: bidId, gross_cents: 12_345 },
            ],
          };
        }
        if (sql.includes('FROM settlements')) return { rows: [settlementRow] };
        if (sql.includes('FROM invoices')) return { rows: [invoiceRow] };
        if (sql.includes('FROM bids')) return { rows: [{ id: bidId, amount_cents: 12_345 }] };
        throw new Error(`unexpected query: ${sql}`);
      },
      release: () => undefined,
    };
    const fakePool = {
      connect: async () => fakeClient,
      query: async () => {
        throw new Error('handler must go through connect()');
      },
    } as unknown as Pool;

    const adapter = makeAdapter(storageRoot);
    const key = `batch-${runId}.ndjson`;
    await adapter.put(
      BUCKET,
      key,
      serializeBatch([
        { record_type: 'settlement', ...settlementRow },
        { record_type: 'invoice', ...invoiceRow },
      ]),
    );

    const report = await runHandler(
      createReconHandler({ pool: fakePool, storage: adapter }),
      runId,
      key,
    );
    expect(codes(report)).toEqual(['INVOICE_TOTAL_MISMATCH']);
    expect(report.discrepancies[0]).toMatchObject({
      auction_id: auctionId,
      field: 'invoice_total_cents',
      expected: 12_345,
      actual: 12_346,
    });
  });
});
