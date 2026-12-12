import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeOk,
  createAuction,
  payOk,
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

/** Hand-computed: expected = round_half_up(gross * fee_bps / 10_000). */
const CASES = [
  { gross: 50, feeBps: 100, commission: 1, note: 'exact .5 rounds up' },
  { gross: 12_345, feeBps: 0, commission: 0, note: 'fee 0 bps' },
  { gross: 12_345, feeBps: 10_000, commission: 12_345, note: 'fee 10000 bps' },
  { gross: 999, feeBps: 333, commission: 33, note: '33.2667 -> 33' },
  { gross: 12_345, feeBps: 678, commission: 837, note: '836.991 -> 837' },
  { gross: 100_000_000_000, feeBps: 9_999, commission: 99_990_000_000, note: 'max gross' },
];

describe('rounding through the API (hand-computed expectations)', () => {
  it.each(CASES)(
    'gross=$gross fee_bps=$feeBps -> commission $commission ($note)',
    async ({ gross, feeBps, commission }) => {
      const runId = ctx.runs.make('rounding');
      const auction = await createAuction(ctx.app, runId, {
        starting_price_cents: gross,
        fee_bps: feeBps,
      });
      await placeBidOk(ctx.app, runId, auction.id, gross);
      await closeOk(ctx.app, runId, auction.id);
      const payment = await payOk(ctx.app, runId, auction.id, `round-${gross}-${feeBps}`, gross);
      expect(payment.settlement.commission_cents).toBe(commission);
      expect(payment.settlement.seller_settlement_cents).toBe(gross - commission);
      expect(payment.invoice.commission_cents).toBe(commission);
      expect(payment.invoice.seller_net_cents).toBe(gross - commission);
      expect(payment.invoice.invoice_total_cents).toBe(gross);
    },
  );
});
