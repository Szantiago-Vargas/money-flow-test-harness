import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { AuctionPage } from './pages/AuctionPage.js';

// US-007/US-008: idempotency in the browser.

async function closedAuctionPage(
  page: Page,
  runId: string,
  data: { email(name: string): string; title(prefix: string): string },
): Promise<{ auctionPage: AuctionPage; auctionId: string }> {
  const auctionPage = new AuctionPage(page);
  await auctionPage.gotoRun(runId);
  await auctionPage.createAuction({
    sellerEmail: data.email('seller'),
    title: data.title('Sale'),
    startingPriceCents: 10_000,
    feeBps: 1_000,
  });
  const auctionIdText = await page.getByTestId('auction-id').textContent();
  const auctionId = auctionIdText?.match(/[0-9a-f]{8}-[0-9a-f-]{27,36}/i)?.[0];
  expect(auctionId).toBeTruthy();
  await auctionPage.placeBid(data.email('bidder'), 15_000, 1);
  await auctionPage.close();
  return { auctionPage, auctionId: auctionId! };
}

test('sequential re-submit of the same payment attempt replays consistently (same UI result, DB has 1+1)', async ({
  page,
  runId,
  db,
  data,
}) => {
  const { auctionPage, auctionId } = await closedAuctionPage(page, runId, data);

  // First submit of the attempt: generates the Idempotency-Key.
  const first = await auctionPage.payAndCapture(15_000);
  expect(first.status).toBe(201);
  const firstInvoiceNumber = await auctionPage.invoiceNumber();

  // Second submit of the SAME attempt (same auction + amount): the UI
  // keeps the same key, so the API replays and the UI shows the same
  // result with no error.
  await auctionPage.pay(15_000);
  await expect(auctionPage.resultPanel).toBeVisible();
  await expect(page.getByTestId('error-code')).toBeHidden();
  expect(await auctionPage.invoiceNumber()).toBe(firstInvoiceNumber);
  expect(await auctionPage.settlementCommissionCents()).toBe(
    first.body.settlement.commission_cents,
  );

  const settlements = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM settlements WHERE auction_id = $1',
    [auctionId],
  );
  const invoices = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM invoices WHERE auction_id = $1',
    [auctionId],
  );
  expect(settlements.rows[0]!.n).toBe(1);
  expect(invoices.rows[0]!.n).toBe(1);
});

test('double-clicking Pay ends in a consistent success state with exactly 1 settlement and 1 invoice (final state only)', async ({
  page,
  runId,
  db,
  data,
}) => {
  const { auctionId } = await closedAuctionPage(page, runId, data);
  const auctionPage = new AuctionPage(page);

  const paymentStatuses: number[] = [];
  page.on('response', (res) => {
    if (res.request().method() === 'POST' && res.url().includes('/payments')) {
      paymentStatuses.push(res.status());
    }
  });

  await auctionPage.payByDoubleClick(15_000);

  // Final state assertions only — never timing.
  for (const status of paymentStatuses) {
    expect(status).toBeLessThan(500);
  }
  const settlements = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM settlements WHERE auction_id = $1',
    [auctionId],
  );
  const invoices = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM invoices WHERE auction_id = $1',
    [auctionId],
  );
  expect(settlements.rows[0]!.n).toBe(1);
  expect(invoices.rows[0]!.n).toBe(1);
  const state = await db.query<{ status: string }>('SELECT status FROM auctions WHERE id = $1', [
    auctionId,
  ]);
  expect(state.rows[0]!.status).toBe('settled');
});
