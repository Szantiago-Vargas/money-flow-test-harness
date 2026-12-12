import type { Pool } from 'pg';
import { ReconExecutionError } from './report.js';

/**
 * Batch file format: NDJSON, one settlement/invoice record per line,
 * ordered by auction_id (settlement before invoice for the same auction).
 * Records mirror the DB rows of one test_run_id; they are the "expected"
 * side the handler compares against PostgreSQL.
 */
export interface SettlementBatchRecord {
  record_type: 'settlement';
  auction_id: string;
  fee_bps: number;
  gross_cents: number;
  commission_cents: number;
  seller_settlement_cents: number;
}

export interface InvoiceBatchRecord {
  record_type: 'invoice';
  auction_id: string;
  invoice_number: string;
  gross_cents: number;
  commission_cents: number;
  seller_net_cents: number;
  invoice_total_cents: number;
}

export type BatchRecord = SettlementBatchRecord | InvoiceBatchRecord;

export function serializeBatch(records: BatchRecord[]): string {
  if (records.length === 0) {
    return '';
  }
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parseBatch(text: string): BatchRecord[] {
  const records: BatchRecord[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new ReconExecutionError(`Invalid batch record at line ${i + 1}: not valid JSON`);
    }
    if (!isRecordObject(parsed) || typeof parsed.auction_id !== 'string') {
      throw new ReconExecutionError(`Invalid batch record at line ${i + 1}: missing auction_id`);
    }
    if (parsed.record_type === 'settlement') {
      records.push(parsed as unknown as SettlementBatchRecord);
    } else if (parsed.record_type === 'invoice') {
      records.push(parsed as unknown as InvoiceBatchRecord);
    } else {
      throw new ReconExecutionError(
        `Invalid batch record at line ${i + 1}: unknown record_type ${String(parsed.record_type)}`,
      );
    }
  }
  return records;
}

/** Build the batch records for one run from its DB rows (deterministic order). */
export async function buildBatchRecords(pool: Pool, testRunId: string): Promise<BatchRecord[]> {
  const settlements = await pool.query<SettlementBatchRecord & { record_type: string }>(
    `SELECT 'settlement' AS record_type, auction_id, fee_bps, gross_cents, commission_cents, seller_settlement_cents
     FROM settlements WHERE test_run_id = $1 ORDER BY auction_id ASC`,
    [testRunId],
  );
  const invoices = await pool.query<InvoiceBatchRecord & { record_type: string }>(
    `SELECT 'invoice' AS record_type, auction_id, invoice_number, gross_cents, commission_cents, seller_net_cents, invoice_total_cents
     FROM invoices WHERE test_run_id = $1 ORDER BY auction_id ASC`,
    [testRunId],
  );
  const byAuction = new Map<string, BatchRecord[]>();
  for (const row of settlements.rows) {
    const list = byAuction.get(row.auction_id) ?? [];
    list.push(row as SettlementBatchRecord);
    byAuction.set(row.auction_id, list);
  }
  for (const row of invoices.rows) {
    const list = byAuction.get(row.auction_id) ?? [];
    list.push(row as InvoiceBatchRecord);
    byAuction.set(row.auction_id, list);
  }
  const records: BatchRecord[] = [];
  for (const auctionId of [...byAuction.keys()].sort()) {
    records.push(...byAuction.get(auctionId)!);
  }
  return records;
}

export async function buildBatchText(pool: Pool, testRunId: string): Promise<string> {
  return serializeBatch(await buildBatchRecords(pool, testRunId));
}
