import { expect, test } from './fixtures.js';
import { AuctionPage } from './pages/AuctionPage.js';

// US-004: rounding in the browser. Hand-computed expectations:
// expected = round_half_up(gross * fee_bps / 10_000).
const CASES = [
  { gross: 50, feeBps: 100, commission: 1, note: 'exact .5 rounds up' },
  { gross: 12_345, feeBps: 0, commission: 0, note: 'fee 0 bps' },
  { gross: 12_345, feeBps: 10_000, commission: 12_345, note: 'fee 10000 bps' },
  { gross: 999, feeBps: 333, commission: 33, note: 'odd gross, 33.2667 -> 33' },
  { gross: 12_345, feeBps: 678, commission: 837, note: '836.991 -> 837' },
];

for (const { gross, feeBps, commission, note } of CASES) {
  // US-004
  test(`rounding gross=${gross} fee_bps=${feeBps} -> commission ${commission} (${note})`, async ({
    page,
    runId,
    dbReads,
    data,
  }) => {
    const auctionPage = new AuctionPage(page);
    await auctionPage.gotoRun(runId);
    await auctionPage.createAuction({
      sellerEmail: data.email('seller'),
      title: data.title('Rounding sale'),
      startingPriceCents: gross,
      feeBps,
    });
    const auctionId = await auctionPage.auctionId();

    await auctionPage.placeBid(data.email('bidder'), gross, 1);
    await auctionPage.close();

    const captured = await auctionPage.payAndCapture(gross);
    expect(captured.status).toBe(201);

    const dbSettlement = await dbReads.settlement(auctionId);
    expect(dbSettlement).not.toBeNull();

    // Three-way equality: raw API JSON = UI integer cents = DB, and the
    // hand-computed expectation.
    expect(captured.body.settlement.commission_cents).toBe(commission);
    expect(await auctionPage.settlementCommissionCents()).toBe(commission);
    expect(dbSettlement!.commission_cents).toBe(commission);
    expect(await auctionPage.settlementSellerCents()).toBe(gross - commission);
    expect(dbSettlement!.seller_settlement_cents).toBe(gross - commission);
  });
}
