import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures.js';
import { AuctionPage } from './pages/AuctionPage.js';

// US-010: per-test runId isolation. Every parallel test gets its own
// runId from the fixture (worker + uuid); here one test opens ANOTHER
// run's auction URL and must see NOT_FOUND with no cross-run rows.

test("opening another run's auction shows NOT_FOUND and creates no cross-run rows", async ({
  page,
  runId,
  db,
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
  const auctionIdText = await page.getByTestId('auction-id').textContent();
  const auctionId = auctionIdText?.match(/[0-9a-f]{8}-[0-9a-f-]{27,36}/i)?.[0];
  expect(auctionId).toBeTruthy();

  const otherRunId = `e2e-other-${randomUUID()}`;
  expect(otherRunId).not.toBe(runId);

  await auctionPage.gotoRun(otherRunId, auctionId);
  expect(await auctionPage.errorCodeText()).toBe('NOT_FOUND');

  const crossRows = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM auctions WHERE test_run_id = $1',
    [otherRunId],
  );
  expect(crossRows.rows[0]!.n).toBe(0);

  const ownRows = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM auctions WHERE test_run_id = $1',
    [runId],
  );
  expect(ownRows.rows[0]!.n).toBe(1);
});
