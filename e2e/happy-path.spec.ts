import { expect, test } from './fixtures.js';
import { AuctionPage } from './pages/AuctionPage.js';

// US-012: full flow in a real browser (chromium + firefox projects), money
// verified directly in PostgreSQL. Also covers US-004/US-005/US-006.
test('full flow: create -> 3 bids -> close -> pay, UI = API = DB to the cent', async ({
  page,
  runId,
  db,
  data,
}) => {
  const auctionPage = new AuctionPage(page);
  await auctionPage.gotoRun(runId);

  await auctionPage.createAuction({
    sellerEmail: data.email('seller'),
    title: data.title('Synthetic sale'),
    startingPriceCents: 10_000,
    feeBps: 1_000,
  });
  const auctionIdText = await page.getByTestId('auction-id').textContent();
  const auctionId = auctionIdText?.match(/[0-9a-f]{8}-[0-9a-f-]{27,36}/i)?.[0];
  expect(auctionId, 'auction id shown by the UI').toBeTruthy();

  await auctionPage.placeBid(data.email('first'), 10_000, 1);
  await auctionPage.placeBid(data.email('second'), 12_500, 2);
  await auctionPage.placeBid(data.email('third'), 15_000, 3);

  await auctionPage.close();

  const captured = await auctionPage.payAndCapture(15_000);
  expect(captured.status).toBe(201);
  expect(captured.body.auction_id).toBe(auctionId);
  expect(captured.body.status).toBe('settled');

  // DB truth.
  const auctionRow = await db.query<{ status: string; gross_cents: number; fee_bps: number }>(
    'SELECT status, gross_cents, fee_bps FROM auctions WHERE id = $1',
    [auctionId],
  );
  const settlementRows = await db.query<{
    gross_cents: number;
    commission_cents: number;
    seller_settlement_cents: number;
  }>(
    'SELECT gross_cents, commission_cents, seller_settlement_cents FROM settlements WHERE auction_id = $1',
    [auctionId],
  );
  const invoiceRows = await db.query<{
    invoice_number: string;
    gross_cents: number;
    commission_cents: number;
    seller_net_cents: number;
    invoice_total_cents: number;
  }>(
    'SELECT invoice_number, gross_cents, commission_cents, seller_net_cents, invoice_total_cents FROM invoices WHERE auction_id = $1',
    [auctionId],
  );
  expect(auctionRow.rows[0]!.status).toBe('settled');
  expect(settlementRows.rows).toHaveLength(1);
  expect(invoiceRows.rows).toHaveLength(1);

  const dbSettlement = settlementRows.rows[0]!;
  const dbInvoice = invoiceRows.rows[0]!;
  expect(dbSettlement.gross_cents).toBe(
    dbSettlement.commission_cents + dbSettlement.seller_settlement_cents,
  );
  expect(dbInvoice.invoice_total_cents).toBe(dbInvoice.gross_cents);
  expect(dbInvoice.gross_cents).toBe(dbInvoice.commission_cents + dbInvoice.seller_net_cents);

  // Commission equals the independent BigInt oracle AND the SQL function.
  const gross = 15_000;
  const feeBps = 1_000;
  const oracle = Number((BigInt(gross) * BigInt(feeBps) + 5_000n) / 10_000n);
  const sqlCommission = await db.query<{ commission_cents: number }>(
    'SELECT calc_commission_cents($1::bigint, $2::int) AS commission_cents',
    [gross, feeBps],
  );
  expect(sqlCommission.rows[0]!.commission_cents).toBe(oracle);
  expect(dbSettlement.commission_cents).toBe(oracle);

  // Three-way equality: raw API JSON = UI-displayed integer cents = DB.
  expect(captured.body.settlement.commission_cents).toBe(dbSettlement.commission_cents);
  expect(await auctionPage.settlementCommissionCents()).toBe(dbSettlement.commission_cents);
  expect(captured.body.settlement.seller_settlement_cents).toBe(
    dbSettlement.seller_settlement_cents,
  );
  expect(await auctionPage.settlementSellerCents()).toBe(dbSettlement.seller_settlement_cents);
  expect(captured.body.invoice.invoice_total_cents).toBe(dbInvoice.invoice_total_cents);
  expect(await auctionPage.invoiceTotalCents()).toBe(dbInvoice.invoice_total_cents);
  expect(await auctionPage.grossCents()).toBe(dbSettlement.gross_cents);
  expect(captured.body.invoice.invoice_number).toBe(dbInvoice.invoice_number);
  expect(await auctionPage.invoiceNumber()).toBe(dbInvoice.invoice_number);
});
