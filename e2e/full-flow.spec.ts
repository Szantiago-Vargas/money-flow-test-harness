import { expect, test } from './fixtures.js';
import { AuctionPage } from './pages/AuctionPage.js';

// US-012: full flow in a real browser (chromium + firefox projects), money
// verified directly in PostgreSQL. Also covers US-004/US-005/US-006.
// Gross 12_345 @ 678 bps is a rounding case: 12345*678/10_000 = 836.991 -> 837.
test('full flow: create -> 3 bids -> close -> pay, UI = API = DB to the cent', async ({
  page,
  runId,
  dbReads,
  data,
}) => {
  const auctionPage = new AuctionPage(page);
  await auctionPage.gotoRun(runId);

  await auctionPage.createAuction({
    sellerEmail: data.email('seller'),
    title: data.title('Synthetic sale'),
    startingPriceCents: 10_000,
    feeBps: 678,
  });
  const auctionId = await auctionPage.auctionId();

  await auctionPage.placeBid(data.email('first'), 11_000, 1);
  await auctionPage.placeBid(data.email('second'), 12_000, 2);
  await auctionPage.placeBid(data.email('third'), 12_345, 3);

  await auctionPage.close();

  const captured = await auctionPage.payAndCapture(12_345);
  expect(captured.status).toBe(201);
  expect(captured.body.auction_id).toBe(auctionId);
  expect(captured.body.status).toBe('settled');
  // Hand-computed: round_half_up(12345 * 678 / 10_000) = round(836.991) = 837.
  expect(captured.body.settlement.commission_cents).toBe(837);

  // DB truth, read through the dbReads helpers.
  const dbAuction = await dbReads.auction(auctionId);
  const dbSettlement = await dbReads.settlement(auctionId);
  const dbInvoice = await dbReads.invoice(auctionId);
  const dbBids = await dbReads.bids(auctionId);

  expect(dbAuction?.status).toBe('settled');
  expect(dbAuction?.gross_cents).toBe(12_345);
  expect(dbAuction?.fee_bps).toBe(678);

  expect(dbBids).toHaveLength(3);
  expect(dbBids.map((b) => b.amount_cents)).toEqual([11_000, 12_000, 12_345]);
  const winningBid = dbBids.find((b) => b.amount_cents === 12_345);
  expect(winningBid).toBeDefined();
  expect(dbAuction?.winning_bid_id).toBe(winningBid!.id);

  expect(dbSettlement).not.toBeNull();
  expect(dbInvoice).not.toBeNull();
  expect(dbSettlement!.gross_cents).toBe(12_345);
  expect(dbSettlement!.gross_cents).toBe(
    dbSettlement!.commission_cents + dbSettlement!.seller_settlement_cents,
  );
  expect(dbInvoice!.gross_cents).toBe(12_345);
  expect(dbInvoice!.invoice_total_cents).toBe(dbInvoice!.gross_cents);
  expect(dbInvoice!.gross_cents).toBe(dbInvoice!.commission_cents + dbInvoice!.seller_net_cents);
  expect(await dbReads.countForAuction('settlements', auctionId)).toBe(1);
  expect(await dbReads.countForAuction('invoices', auctionId)).toBe(1);

  // Commission equals the independent BigInt oracle, the SQL function, and
  // appears identically in settlement AND invoice rows.
  const oracle = Number((BigInt(12_345) * BigInt(678) + 5_000n) / 10_000n);
  expect(oracle).toBe(837);
  expect(dbSettlement!.commission_cents).toBe(oracle);
  expect(dbInvoice!.commission_cents).toBe(oracle);
  expect(await dbReads.sqlCommission(12_345, 678)).toBe(oracle);

  // Three-way equality: raw API JSON = UI-displayed integer cents = DB.
  expect(captured.body.settlement.commission_cents).toBe(dbSettlement!.commission_cents);
  expect(await auctionPage.settlementCommissionCents()).toBe(dbSettlement!.commission_cents);
  expect(captured.body.settlement.seller_settlement_cents).toBe(
    dbSettlement!.seller_settlement_cents,
  );
  expect(await auctionPage.settlementSellerCents()).toBe(dbSettlement!.seller_settlement_cents);
  expect(captured.body.invoice.invoice_total_cents).toBe(dbInvoice!.invoice_total_cents);
  expect(await auctionPage.invoiceTotalCents()).toBe(dbInvoice!.invoice_total_cents);
  expect(await auctionPage.grossCents()).toBe(12_345);
  expect(captured.body.invoice.invoice_number).toBe(dbInvoice!.invoice_number);
  expect(await auctionPage.invoiceNumber()).toBe(dbInvoice!.invoice_number);
});
