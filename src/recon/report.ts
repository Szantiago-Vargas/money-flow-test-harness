/**
 * Report and event types for the reconciliation handler.
 *
 * Determinism contract: reports contain no timestamps and no variable
 * parts; discrepancies are sorted by (auction_id, code, field) and
 * expected/actual are integers (cents, or counts) except for non-money
 * string fields such as invoice_number. The same batch + same DB state
 * always yields a byte-identical report JSON.
 */

export type DiscrepancyCode =
  | 'SETTLEMENT_COMMISSION_MISMATCH'
  | 'INVOICE_TOTAL_MISMATCH'
  | 'INVOICE_BREAKDOWN_MISMATCH'
  | 'MISSING_SETTLEMENT'
  | 'MISSING_INVOICE'
  | 'DUPLICATE_SETTLEMENT_RECORD'
  | 'DUPLICATE_INVOICE_RECORD'
  | 'BATCH_VS_DB_MISMATCH'
  | 'AUCTION_GROSS_VS_WINNING_BID_MISMATCH';

export interface Discrepancy {
  code: DiscrepancyCode;
  auction_id: string;
  field: string;
  expected: number | string;
  actual: number | string;
}

export interface ReconCounts {
  batch_records: number;
  settled_auctions: number;
  settlements_checked: number;
  invoices_checked: number;
  discrepancies: number;
}

export interface ReconReport {
  test_run_id: string;
  bucket: string;
  key: string;
  status: 'clean' | 'discrepancies';
  counts: ReconCounts;
  discrepancies: Discrepancy[];
}

/** Execution-level failures (missing batch, malformed batch, DB down…). */
export class ReconExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReconExecutionError';
  }
}
