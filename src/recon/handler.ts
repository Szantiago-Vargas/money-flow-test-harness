import type { Pool, PoolClient } from 'pg';
import { calcCommissionCents } from '../money/index.js';
import {
  parseBatch,
  type BatchRecord,
  type InvoiceBatchRecord,
  type SettlementBatchRecord,
} from './batch.js';
import { ReconExecutionError, type Discrepancy, type ReconReport } from './report.js';
import type { StorageAdapter } from './storage.js';

/** S3 object-created-style event (bucket/key/test_run_id), per handler spec. */
export interface ReconEvent {
  bucket: string;
  key: string;
  test_run_id: string;
}

export interface ReconContext {
  requestId: string;
  /** Structured log sink: one JSON line per call. Defaults to stdout. */
  logLine?: (line: string) => void;
}

interface AuctionRowDb {
  id: string;
  status: string;
  winning_bid_id: string | null;
  gross_cents: number | null;
}

interface SettlementRowDb {
  auction_id: string;
  fee_bps: number;
  gross_cents: number;
  commission_cents: number;
  seller_settlement_cents: number;
}

interface InvoiceRowDb {
  auction_id: string;
  invoice_number: string;
  gross_cents: number;
  commission_cents: number;
  seller_net_cents: number;
  invoice_total_cents: number;
}

interface BidRowDb {
  id: string;
  amount_cents: number;
}

/**
 * Run `fn` inside a READ ONLY transaction. The reconciliation handler is
 * provably read-only: PostgreSQL itself rejects any write attempted on
 * this connection ("cannot execute INSERT/UPDATE/DELETE in a read-only
 * transaction"), which the test suite verifies directly.
 */
export async function withReadOnlyTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Create the Lambda-shaped reconciliation handler.
 *
 * Check priority / root-cause de-duplication (one root cause ⇒ one
 * discrepancy; see docs/reconciliation.md):
 *   1. Missing DB rows for a settled auction (MISSING_SETTLEMENT /
 *      MISSING_INVOICE, individual codes — checks 3/4/8 merged).
 *   2. Duplicate batch records per auction+type (suppresses batch-vs-DB
 *      comparisons for that type).
 *   3. Internal DB checks: settlement commission recomputed from
 *      src/money; auction gross vs winning bid; invoice total internal.
 *   4. Invoice-vs-settlement breakdown — suppressed when the settlement
 *     commission already failed recomputation (that is the root cause).
 *   5. Batch-vs-DB field comparison — suppressed for a record type whose
 *      DB row already produced an internal discrepancy.
 */
export function createReconHandler(deps: { pool: Pool; storage: StorageAdapter }) {
  const { pool, storage } = deps;

  return async function handler(event: ReconEvent, context: ReconContext): Promise<ReconReport> {
    const requestId = context.requestId;
    const emit = (fields: Record<string, unknown>): void => {
      const line = JSON.stringify({ request_id: requestId, ...fields });
      if (context.logLine) {
        context.logLine(line);
      } else {
        process.stdout.write(`${line}\n`);
      }
    };

    emit({
      event: 'reconciliation.started',
      test_run_id: event.test_run_id,
      bucket: event.bucket,
      key: event.key,
    });

    const batchText = await storage.get(event.bucket, event.key);
    if (batchText === null) {
      throw new ReconExecutionError(`Batch not found: s3://${event.bucket}/${event.key}`);
    }
    const records = parseBatch(batchText);

    const discrepancies: Discrepancy[] = [];
    const add = (d: Discrepancy): void => {
      discrepancies.push(d);
    };

    const counts = await withReadOnlyTransaction(pool, async (client) => {
      const auctionsRes = await client.query<AuctionRowDb>(
        'SELECT id, status, winning_bid_id, gross_cents FROM auctions WHERE test_run_id = $1 ORDER BY id ASC',
        [event.test_run_id],
      );
      const settlementsRes = await client.query<SettlementRowDb>(
        `SELECT auction_id, fee_bps, gross_cents, commission_cents, seller_settlement_cents
         FROM settlements WHERE test_run_id = $1 ORDER BY auction_id ASC`,
        [event.test_run_id],
      );
      const invoicesRes = await client.query<InvoiceRowDb>(
        `SELECT auction_id, invoice_number, gross_cents, commission_cents, seller_net_cents, invoice_total_cents
         FROM invoices WHERE test_run_id = $1 ORDER BY auction_id ASC`,
        [event.test_run_id],
      );
      const bidsRes = await client.query<BidRowDb>(
        'SELECT id, amount_cents FROM bids WHERE test_run_id = $1',
        [event.test_run_id],
      );

      const auctionById = new Map(auctionsRes.rows.map((r) => [r.id, r]));
      const settlementByAuction = new Map(settlementsRes.rows.map((r) => [r.auction_id, r]));
      const invoiceByAuction = new Map(invoicesRes.rows.map((r) => [r.auction_id, r]));
      const bidById = new Map(bidsRes.rows.map((r) => [r.id, r]));

      const batchSettlements = new Map<string, SettlementBatchRecord[]>();
      const batchInvoices = new Map<string, InvoiceBatchRecord[]>();
      for (const record of records) {
        if (record.record_type === 'settlement') {
          const list = batchSettlements.get(record.auction_id) ?? [];
          list.push(record);
          batchSettlements.set(record.auction_id, list);
        } else {
          const list = batchInvoices.get(record.auction_id) ?? [];
          list.push(record);
          batchInvoices.set(record.auction_id, list);
        }
      }

      const settledAuctions = auctionsRes.rows.filter((a) => a.status === 'settled');
      const universe = new Set<string>([
        ...settledAuctions.map((a) => a.id),
        ...batchSettlements.keys(),
        ...batchInvoices.keys(),
      ]);

      for (const auctionId of universe) {
        const auction = auctionById.get(auctionId);
        const dbSettlement = settlementByAuction.get(auctionId);
        const dbInvoice = invoiceByAuction.get(auctionId);
        const batchSettlementList = batchSettlements.get(auctionId) ?? [];
        const batchInvoiceList = batchInvoices.get(auctionId) ?? [];

        // Batch references an auction this run does not have.
        if (!auction) {
          add({
            code: 'BATCH_VS_DB_MISMATCH',
            auction_id: auctionId,
            field: 'auction_id',
            expected: 'present in DB',
            actual: 'missing',
          });
          continue;
        }

        const duplicateSettlement = batchSettlementList.length > 1;
        const duplicateInvoice = batchInvoiceList.length > 1;

        // 1. Missing rows (settled auctions only; individual codes).
        let settlementInternalFailed = false;
        let invoiceInternalFailed = false;
        if (auction.status === 'settled') {
          if (!dbSettlement) {
            add({
              code: 'MISSING_SETTLEMENT',
              auction_id: auctionId,
              field: 'settlement',
              expected: 1,
              actual: 0,
            });
          }
          if (!dbInvoice) {
            add({
              code: 'MISSING_INVOICE',
              auction_id: auctionId,
              field: 'invoice',
              expected: 1,
              actual: 0,
            });
          }
        }

        // 2. Duplicate batch records.
        if (duplicateSettlement) {
          add({
            code: 'DUPLICATE_SETTLEMENT_RECORD',
            auction_id: auctionId,
            field: 'settlement_count',
            expected: 1,
            actual: batchSettlementList.length,
          });
        }
        if (duplicateInvoice) {
          add({
            code: 'DUPLICATE_INVOICE_RECORD',
            auction_id: auctionId,
            field: 'invoice_count',
            expected: 1,
            actual: batchInvoiceList.length,
          });
        }

        // 3a. Settlement commission recomputed from gross + fee snapshot.
        if (dbSettlement) {
          const expectedCommission = calcCommissionCents(
            dbSettlement.gross_cents,
            dbSettlement.fee_bps,
          );
          if (expectedCommission !== dbSettlement.commission_cents) {
            settlementInternalFailed = true;
            add({
              code: 'SETTLEMENT_COMMISSION_MISMATCH',
              auction_id: auctionId,
              field: 'commission_cents',
              expected: expectedCommission,
              actual: dbSettlement.commission_cents,
            });
          }
        }

        // 3b. Auction gross vs winning bid amount.
        if (auction.winning_bid_id && auction.gross_cents !== null) {
          const winningBid = bidById.get(auction.winning_bid_id);
          if (winningBid && winningBid.amount_cents !== auction.gross_cents) {
            add({
              code: 'AUCTION_GROSS_VS_WINNING_BID_MISMATCH',
              auction_id: auctionId,
              field: 'gross_cents',
              expected: winningBid.amount_cents,
              actual: auction.gross_cents,
            });
          }
        }

        // 3c. Invoice total internal consistency.
        let invoiceTotalOk = true;
        if (dbInvoice) {
          if (dbInvoice.invoice_total_cents !== dbInvoice.gross_cents) {
            invoiceInternalFailed = true;
            invoiceTotalOk = false;
            add({
              code: 'INVOICE_TOTAL_MISMATCH',
              auction_id: auctionId,
              field: 'invoice_total_cents',
              expected: dbInvoice.gross_cents,
              actual: dbInvoice.invoice_total_cents,
            });
          }
        }

        // 4. Invoice vs settlement breakdown (suppressed when the
        // settlement side already failed recomputation: the tampered
        // commission is the root cause, the breakdown diff is its shadow).
        if (dbSettlement && dbInvoice && !settlementInternalFailed && invoiceTotalOk) {
          if (dbInvoice.gross_cents !== dbSettlement.gross_cents) {
            invoiceInternalFailed = true;
            add({
              code: 'INVOICE_BREAKDOWN_MISMATCH',
              auction_id: auctionId,
              field: 'gross_cents',
              expected: dbSettlement.gross_cents,
              actual: dbInvoice.gross_cents,
            });
          } else if (dbInvoice.commission_cents !== dbSettlement.commission_cents) {
            invoiceInternalFailed = true;
            add({
              code: 'INVOICE_BREAKDOWN_MISMATCH',
              auction_id: auctionId,
              field: 'commission_cents',
              expected: dbSettlement.commission_cents,
              actual: dbInvoice.commission_cents,
            });
          }
        }

        // 5. Batch vs DB (suppressed per type when that DB row already
        // produced an internal discrepancy, or the row is missing).
        if (dbSettlement && !duplicateSettlement && !settlementInternalFailed) {
          const batch = batchSettlementList[0];
          if (batch) {
            const fields: Array<
              'fee_bps' | 'gross_cents' | 'commission_cents' | 'seller_settlement_cents'
            > = ['fee_bps', 'gross_cents', 'commission_cents', 'seller_settlement_cents'];
            for (const field of fields) {
              if (batch[field] !== dbSettlement[field]) {
                add({
                  code: 'BATCH_VS_DB_MISMATCH',
                  auction_id: auctionId,
                  field,
                  expected: dbSettlement[field] as number,
                  actual: batch[field] as number,
                });
              }
            }
          }
        }
        // Batch claims a settlement the DB does not have. For a SETTLED
        // auction this is already reported as MISSING_SETTLEMENT (rule 1),
        // so only non-settled auctions reach this branch.
        if (
          !dbSettlement &&
          !duplicateSettlement &&
          batchSettlementList[0] &&
          auction.status !== 'settled'
        ) {
          add({
            code: 'BATCH_VS_DB_MISMATCH',
            auction_id: auctionId,
            field: 'settlement',
            expected: 'present in DB',
            actual: 'missing',
          });
        }
        if (dbInvoice && !duplicateInvoice && !invoiceInternalFailed) {
          const batch = batchInvoiceList[0];
          if (batch) {
            const fields: Array<
              | 'invoice_number'
              | 'gross_cents'
              | 'commission_cents'
              | 'seller_net_cents'
              | 'invoice_total_cents'
            > = [
              'invoice_number',
              'gross_cents',
              'commission_cents',
              'seller_net_cents',
              'invoice_total_cents',
            ];
            for (const field of fields) {
              if (batch[field] !== dbInvoice[field]) {
                add({
                  code: 'BATCH_VS_DB_MISMATCH',
                  auction_id: auctionId,
                  field,
                  expected: dbInvoice[field] as number | string,
                  actual: batch[field] as number | string,
                });
              }
            }
          }
        }
        if (
          !dbInvoice &&
          !duplicateInvoice &&
          batchInvoiceList[0] &&
          auction.status !== 'settled'
        ) {
          add({
            code: 'BATCH_VS_DB_MISMATCH',
            auction_id: auctionId,
            field: 'invoice',
            expected: 'present in DB',
            actual: 'missing',
          });
        }
      }

      return {
        batch_records: records.length,
        settled_auctions: settledAuctions.length,
        settlements_checked: settlementsRes.rows.length,
        invoices_checked: invoicesRes.rows.length,
      };
    });

    discrepancies.sort((a, b) => {
      if (a.auction_id !== b.auction_id) return a.auction_id < b.auction_id ? -1 : 1;
      if (a.code !== b.code) return a.code < b.code ? -1 : 1;
      if (a.field !== b.field) return a.field < b.field ? -1 : 1;
      return 0;
    });

    for (const d of discrepancies) {
      const moneyFields: Record<string, unknown> = {};
      if (typeof d.actual === 'number' && d.field.endsWith('_cents')) {
        moneyFields[d.field] = d.actual;
        moneyFields.expected_cents = d.expected;
        moneyFields.actual_cents = d.actual;
      }
      emit({
        event: 'reconciliation.discrepancy',
        test_run_id: event.test_run_id,
        auction_id: d.auction_id,
        code: d.code,
        field: d.field,
        expected: d.expected,
        actual: d.actual,
        ...moneyFields,
      });
    }

    const report: ReconReport = {
      test_run_id: event.test_run_id,
      bucket: event.bucket,
      key: event.key,
      status: discrepancies.length === 0 ? 'clean' : 'discrepancies',
      counts: { ...counts, discrepancies: discrepancies.length },
      discrepancies,
    };

    emit({
      event: 'reconciliation.completed',
      test_run_id: event.test_run_id,
      bucket: event.bucket,
      key: event.key,
      status: report.status,
      batch_records: counts.batch_records,
      settled_auctions: counts.settled_auctions,
      discrepancies: discrepancies.length,
    });

    return report;
  };
}

export type ReconHandler = ReturnType<typeof createReconHandler>;
export type { BatchRecord };
