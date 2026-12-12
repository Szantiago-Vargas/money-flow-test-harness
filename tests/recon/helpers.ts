import { calcInvoice, calcSettlement } from '../../src/money/money.js';
import { buildBatchText } from '../../src/recon/batch.js';
import { createReconHandler, type ReconHandler } from '../../src/recon/handler.js';
import type { ReconReport } from '../../src/recon/report.js';
import { LocalStorageAdapter } from '../../src/recon/storage.js';
import {
  RunRegistry,
  closeAuction,
  createPool,
  insertAuction,
  insertBid,
  insertInvoice,
  insertSettlement,
  settleAuction,
  type Pool,
} from '../db/helpers.js';

export { RunRegistry, createPool };
export type { Pool };

export const BUCKET = 'recon-batches';

export interface SettledFixture {
  auctionId: string;
  bidId: string;
  settlementId: string;
  invoiceId: string;
  grossCents: number;
  feeBps: number;
  commissionCents: number;
  sellerCents: number;
}

/**
 * Create a fully settled auction through the same INSERTs the API makes
 * (settlement + invoice while closed, then settle). Defaults are the
 * rounding case 12345 @ 678 bps -> commission 837 (not an exact integer),
 * so floor-vs-round-half-up bugs are observable.
 */
export async function makeSettled(
  pool: Pool,
  testRunId: string,
  overrides: { grossCents?: number; feeBps?: number } = {},
): Promise<SettledFixture> {
  const grossCents = overrides.grossCents ?? 12_345;
  const feeBps = overrides.feeBps ?? 678;
  const auctionId = await insertAuction(pool, testRunId, { feeBps, startingPriceCents: 10_000 });
  const bidId = await insertBid(pool, testRunId, auctionId, grossCents);
  await closeAuction(pool, auctionId, bidId, grossCents);
  const settlement = calcSettlement(grossCents, feeBps);
  const invoice = calcInvoice(grossCents, feeBps);
  const settlementId = await insertSettlement(pool, testRunId, auctionId, {
    feeBps,
    grossCents: settlement.grossCents,
    commissionCents: settlement.commissionCents,
    sellerSettlementCents: settlement.sellerSettlementCents,
  });
  const invoiceId = await insertInvoice(pool, testRunId, auctionId, {
    invoiceNumber: `INV-${auctionId}`,
    grossCents: invoice.grossCents,
    commissionCents: invoice.commissionCents,
    sellerNetCents: invoice.sellerNetCents,
    invoiceTotalCents: invoice.invoiceTotalCents,
  });
  await settleAuction(pool, auctionId);
  return {
    auctionId,
    bidId,
    settlementId,
    invoiceId,
    grossCents,
    feeBps,
    commissionCents: settlement.commissionCents,
    sellerCents: settlement.sellerSettlementCents,
  };
}

export function makeHandler(pool: Pool, storageRoot: string): ReconHandler {
  return createReconHandler({ pool, storage: new LocalStorageAdapter(storageRoot) });
}

export function makeAdapter(storageRoot: string): LocalStorageAdapter {
  return new LocalStorageAdapter(storageRoot);
}

/** Generate the batch for a run from its DB rows and store it. Returns the key. */
export async function writeBatch(
  pool: Pool,
  adapter: LocalStorageAdapter,
  testRunId: string,
  key = `batch-${testRunId}.ndjson`,
): Promise<string> {
  const text = await buildBatchText(pool, testRunId);
  await adapter.put(BUCKET, key, text);
  return key;
}

export async function runHandler(
  handler: ReconHandler,
  testRunId: string,
  key: string,
  logs?: string[],
): Promise<ReconReport> {
  return handler(
    { bucket: BUCKET, key, test_run_id: testRunId },
    {
      requestId: 'recon-test-request',
      logLine: (line) => {
        logs?.push(line);
      },
    },
  );
}
