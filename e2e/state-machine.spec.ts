import { expect, test } from './fixtures.js';
import { AuctionPage } from './pages/AuctionPage.js';

// US-002/US-003/US-005/US-006: state machine and bid rules in the browser,
// asserted via the stable error codes the UI displays.

test('bid after close shows AUCTION_NOT_OPEN', async ({ page, runId, data }) => {
  const auctionPage = new AuctionPage(page);
  await auctionPage.gotoRun(runId);
  await auctionPage.createAuction({
    sellerEmail: data.email('seller'),
    title: data.title('Sale'),
    startingPriceCents: 10_000,
    feeBps: 1_000,
  });
  await auctionPage.placeBid(data.email('bidder'), 15_000, 1);
  await auctionPage.close();

  await auctionPage.placeBid(data.email('late'), 16_000);
  expect(await auctionPage.errorCodeText()).toBe('AUCTION_NOT_OPEN');
});

test('close with no bids shows NO_BIDS', async ({ page, runId, data }) => {
  const auctionPage = new AuctionPage(page);
  await auctionPage.gotoRun(runId);
  await auctionPage.createAuction({
    sellerEmail: data.email('seller'),
    title: data.title('Sale'),
    startingPriceCents: 10_000,
    feeBps: 1_000,
  });

  await page.getByTestId('close-button').click();
  expect(await auctionPage.errorCodeText()).toBe('NO_BIDS');
});

test('bid not higher than the current highest shows BID_NOT_HIGHER', async ({
  page,
  runId,
  data,
}) => {
  const auctionPage = new AuctionPage(page);
  await auctionPage.gotoRun(runId);
  await auctionPage.createAuction({
    sellerEmail: data.email('seller'),
    title: data.title('Sale'),
    startingPriceCents: 10_000,
    feeBps: 1_000,
  });
  await auctionPage.placeBid(data.email('bidder'), 15_000, 1);

  await auctionPage.placeBid(data.email('copycat'), 15_000);
  expect(await auctionPage.errorCodeText()).toBe('BID_NOT_HIGHER');
});

test('paying a wrong amount shows AMOUNT_MISMATCH and the DB has no settlement', async ({
  page,
  runId,
  dbReads,
  data,
}) => {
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

  await auctionPage.pay(14_999);
  expect(await auctionPage.errorCodeText()).toBe('AMOUNT_MISMATCH');

  expect(await dbReads.countForAuction('settlements', auctionId)).toBe(0);
  expect(await dbReads.countForAuction('invoices', auctionId)).toBe(0);
});
