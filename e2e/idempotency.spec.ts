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
  const auctionId = await auctionPage.auctionId();
  await auctionPage.placeBid(data.email('bidder'), 15_000, 1);
  await auctionPage.close();
  return { auctionPage, auctionId };
}

test('sequential re-submit of the same payment attempt replays consistently (same UI result, DB has 1+1)', async ({
  page,
  runId,
  dbReads,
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

  expect(await dbReads.countForAuction('settlements', auctionId)).toBe(1);
  expect(await dbReads.countForAuction('invoices', auctionId)).toBe(1);
});

test('dblclick on Pay sends every payment request with the SAME Idempotency-Key and ends settled with 1+1 rows', async ({
  page,
  runId,
  dbReads,
  data,
}) => {
  const { auctionId } = await closedAuctionPage(page, runId, data);
  const auctionPage = new AuctionPage(page);

  // Capture the wire behaviour of the double-submit: outgoing payment
  // requests (with their Idempotency-Key header) and their responses.
  const paymentKeys: string[] = [];
  const paymentStatuses: number[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/payments')) {
      paymentKeys.push(req.headers()['idempotency-key'] ?? '');
    }
  });
  page.on('response', (res) => {
    if (res.request().method() === 'POST' && res.url().includes('/payments')) {
      paymentStatuses.push(res.status());
    }
  });

  await auctionPage.payByDoubleClick(15_000);
  await expect(auctionPage.resultPanel).toBeVisible();

  // Decisive assertions on the wire (this is what mutation #26 breaks):
  // at least one payment went out, every key is present, and ALL of them
  // are the same key. Every response is a success (201 first, 200 replay).
  expect(paymentKeys.length).toBeGreaterThanOrEqual(1);
  for (const key of paymentKeys) {
    expect(key.length).toBeGreaterThan(0);
  }
  expect(new Set(paymentKeys).size).toBe(1);
  expect(paymentStatuses.length).toBeGreaterThanOrEqual(1);
  for (const status of paymentStatuses) {
    expect([200, 201]).toContain(status);
  }

  // Final DB state.
  expect(await dbReads.countForAuction('settlements', auctionId)).toBe(1);
  expect(await dbReads.countForAuction('invoices', auctionId)).toBe(1);
  expect((await dbReads.auction(auctionId))?.status).toBe('settled');
});
