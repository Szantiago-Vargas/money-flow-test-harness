import { expect, test } from './fixtures.js';
import { AuctionPage } from './pages/AuctionPage.js';

// Opening the UI without ?run=<test_run_id> shows a clear error state and
// sends no API request at all.
test('missing run id shows the error state and sends no API request', async ({ page }) => {
  const apiRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/')) {
      apiRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  const auctionPage = new AuctionPage(page);
  await auctionPage.gotoMissingRun();

  await expect(page.getByTestId('run-id-error')).toBeVisible();
  expect(apiRequests).toEqual([]);
});
