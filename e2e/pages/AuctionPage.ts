import { expect, type Locator, type Page } from '@playwright/test';

export interface PaymentBodyLike {
  auction_id: string;
  status: string;
  settlement: {
    gross_cents: number;
    commission_cents: number;
    seller_settlement_cents: number;
  };
  invoice: {
    invoice_number: string;
    gross_cents: number;
    commission_cents: number;
    seller_net_cents: number;
    invoice_total_cents: number;
  };
}

function parseIntegerCents(text: string | null): number {
  const match = (text ?? '').match(/-?\d+/);
  if (!match) {
    throw new Error(`No integer cents found in UI text: ${text ?? ''}`);
  }
  return Number(match[0]);
}

/**
 * Page object for the one-page auction UI. Tests read like stories:
 * create -> bid -> close -> pay. Every action ends in a web-first
 * assertion; there are no fixed sleeps anywhere in this layer.
 */
export class AuctionPage {
  readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  get auctionStatus(): Locator {
    return this.page.getByTestId('auction-status');
  }

  get bidItems(): Locator {
    return this.page.getByTestId('bid-item');
  }

  get errorCode(): Locator {
    return this.page.getByTestId('error-code');
  }

  get resultPanel(): Locator {
    return this.page.getByTestId('result-panel');
  }

  async gotoRun(runId: string, auctionId?: string): Promise<void> {
    const query = auctionId ? `?run=${runId}&auction=${auctionId}` : `?run=${runId}`;
    await this.page.goto(query);
  }

  async gotoMissingRun(): Promise<void> {
    await this.page.goto('/');
  }

  /** The auction id element contains ONLY the id (exact 8-4-4-4-12 uuid). */
  async auctionId(): Promise<string> {
    const locator = this.page.getByTestId('auction-id');
    await expect(locator).toBeVisible();
    const text = ((await locator.textContent()) ?? '').trim();
    expect(text).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    return text;
  }

  async createAuction(input: {
    sellerEmail: string;
    title: string;
    startingPriceCents: number;
    feeBps: number;
  }): Promise<void> {
    await this.page.getByTestId('seller-email-input').fill(input.sellerEmail);
    await this.page.getByTestId('auction-title-input').fill(input.title);
    await this.page.getByTestId('starting-price-input').fill(String(input.startingPriceCents));
    await this.page.getByTestId('fee-bps-input').fill(String(input.feeBps));
    await this.page.getByTestId('create-auction-button').click();
    await expect(this.auctionStatus).toContainText('open');
  }

  async placeBid(
    bidderEmail: string,
    amountCents: number,
    expectedBidCount?: number,
  ): Promise<void> {
    await this.page.getByTestId('bidder-email-input').fill(bidderEmail);
    await this.page.getByTestId('bid-amount-input').fill(String(amountCents));
    await this.page.getByTestId('place-bid-button').click();
    if (expectedBidCount !== undefined) {
      await expect(this.bidItems).toHaveCount(expectedBidCount);
    }
  }

  async close(): Promise<void> {
    await this.page.getByTestId('close-button').click();
    await expect(this.auctionStatus).toContainText('closed');
  }

  /**
   * Submit a payment and capture the raw API response (network event via
   * waitForResponse — never a timeout), so tests can assert the three-way
   * equality: raw API JSON = UI-displayed cents = DB values.
   */
  async payAndCapture(amountCents: number): Promise<{ status: number; body: PaymentBodyLike }> {
    await this.page.getByTestId('pay-amount-input').fill(String(amountCents));
    const responsePromise = this.page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        res.url().includes('/auctions/') &&
        res.url().includes('/payments'),
    );
    await this.page.getByTestId('pay-button').click();
    const response = await responsePromise;
    await expect(this.resultPanel).toBeVisible();
    return { status: response.status(), body: (await response.json()) as PaymentBodyLike };
  }

  /** Submit a payment without capturing the response (e.g. expected errors). */
  async pay(amountCents: number): Promise<void> {
    await this.page.getByTestId('pay-amount-input').fill(String(amountCents));
    await this.page.getByTestId('pay-button').click();
  }

  /** Double-submit the same payment attempt with locator.dblclick(). */
  async payByDoubleClick(amountCents: number): Promise<void> {
    await this.page.getByTestId('pay-amount-input').fill(String(amountCents));
    await this.page.getByTestId('pay-button').dblclick();
    await expect(this.resultPanel).toBeVisible();
  }

  async grossCents(): Promise<number> {
    const locator = this.page.getByTestId('gross-cents');
    await expect(locator).toBeVisible();
    return parseIntegerCents(await locator.textContent());
  }

  async settlementCommissionCents(): Promise<number> {
    const locator = this.page.getByTestId('settlement-commission-cents');
    await expect(locator).toBeVisible();
    return parseIntegerCents(await locator.textContent());
  }

  async settlementSellerCents(): Promise<number> {
    const locator = this.page.getByTestId('settlement-seller-cents');
    await expect(locator).toBeVisible();
    return parseIntegerCents(await locator.textContent());
  }

  async invoiceTotalCents(): Promise<number> {
    const locator = this.page.getByTestId('invoice-total-cents');
    await expect(locator).toBeVisible();
    return parseIntegerCents(await locator.textContent());
  }

  async invoiceNumber(): Promise<string> {
    const locator = this.page.getByTestId('invoice-number');
    await expect(locator).toBeVisible();
    return (await locator.textContent())?.replace('invoice_number:', '').trim() ?? '';
  }

  async errorCodeText(): Promise<string> {
    await expect(this.errorCode).toBeVisible();
    return ((await this.errorCode.textContent()) ?? '').trim();
  }
}
