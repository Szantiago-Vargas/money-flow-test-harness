import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

/**
 * Minimal functional UI for the money-flow harness.
 *
 * This component NEVER computes money: no commission/settlement/invoice
 * math happens in the browser. Every cent value shown comes verbatim from
 * an API response (separate elements show an optional human $ formatting
 * of the same integer). Verification lives in the API tests and in
 * Playwright tests that compare these displayed integers against SQL.
 */

interface AuctionView {
  id: string;
  status: string;
  fee_bps: number;
  starting_price_cents: number;
  winning_bid_id: string | null;
  gross_cents: number | null;
}

interface BidView {
  id: string;
  bidder_email: string;
  amount_cents: number;
}

interface SettlementView {
  gross_cents: number;
  commission_cents: number;
  seller_settlement_cents: number;
}

interface InvoiceView {
  invoice_number: string;
  gross_cents: number;
  commission_cents: number;
  seller_net_cents: number;
  invoice_total_cents: number;
}

interface PaymentResponse {
  auction_id: string;
  status: string;
  settlement: SettlementView;
  invoice: InvoiceView;
}

interface ApiErrorBody {
  error: { code: string; message: string };
}

class ApiClientError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Display-only formatting of an integer-cent value; no money math here. */
function formatCents(cents: number): string {
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const runId = params.get('run');
  const initialAuctionId = params.get('auction');

  const [sellerEmail, setSellerEmail] = useState('seller@example.com');
  const [title, setTitle] = useState('Synthetic sale');
  const [startingPriceCents, setStartingPriceCents] = useState('10000');
  const [feeBps, setFeeBps] = useState('1000');

  const [auction, setAuction] = useState<AuctionView | null>(null);
  const [bids, setBids] = useState<BidView[]>([]);
  const [settlement, setSettlement] = useState<SettlementView | null>(null);
  const [invoice, setInvoice] = useState<InvoiceView | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);

  const [bidderEmail, setBidderEmail] = useState('bidder@example.com');
  const [bidAmountCents, setBidAmountCents] = useState('15000');
  const [payAmountCents, setPayAmountCents] = useState('15000');
  const [paySubmitting, setPaySubmitting] = useState(false);

  // Idempotency-Key lifecycle: generated on the first submit of a payment
  // attempt (auction + amount), kept stable across retries of that same
  // attempt, regenerated only when the auction or the amount changes.
  const payAttemptRef = useRef<{ key: string; auctionId: string; amount: number } | null>(null);
  const payInFlightRef = useRef(false);

  async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!runId) {
      throw new ApiClientError('MISSING_TEST_RUN_ID', 'Missing run id');
    }
    const res = await fetch(`/api${path}`, {
      ...init,
      headers: {
        'X-Test-Run-Id': runId,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });
    const body = (await res.json()) as T | ApiErrorBody;
    if (!res.ok) {
      const errBody = body as ApiErrorBody;
      throw new ApiClientError(
        errBody.error?.code ?? 'UNKNOWN_ERROR',
        errBody.error?.message ?? 'Request failed',
      );
    }
    return body as T;
  }

  function showError(err: unknown): void {
    if (err instanceof ApiClientError) {
      setError({ code: err.code, message: err.message });
    } else {
      setError({ code: 'UNKNOWN_ERROR', message: 'Unknown error' });
    }
  }

  // Initial load of ?auction=<id> (used by the isolation E2E test). This
  // request is written out explicitly (instead of via apiFetch) so it can
  // be mutated independently in mutation checks.
  useEffect(() => {
    if (!runId || !initialAuctionId) {
      return;
    }
    void (async () => {
      try {
        const res = await fetch(`/api/auctions/${initialAuctionId}`, {
          headers: { 'X-Test-Run-Id': runId },
        });
        const body = (await res.json()) as AuctionView & {
          bids: BidView[];
          settlement: SettlementView | null;
          invoice: InvoiceView | null;
        } & ApiErrorBody;
        if (!res.ok) {
          const errBody = body as ApiErrorBody;
          throw new ApiClientError(
            errBody.error?.code ?? 'UNKNOWN_ERROR',
            errBody.error?.message ?? 'Request failed',
          );
        }
        setAuction(body);
        setBids(body.bids ?? []);
        setSettlement(body.settlement ?? null);
        setInvoice(body.invoice ?? null);
        setError(null);
      } catch (err) {
        showError(err);
      }
    })();
  }, [runId, initialAuctionId]);

  if (!runId) {
    return (
      <main>
        <h1>Money-flow test harness</h1>
        <p data-testid="run-id-error">
          Missing run id: open this page with ?run=&lt;test_run_id&gt; so requests can be scoped to
          a test run.
        </p>
      </main>
    );
  }

  async function handleCreate(event: FormEvent): Promise<void> {
    event.preventDefault();
    try {
      const created = await apiFetch<AuctionView>('/auctions', {
        method: 'POST',
        body: JSON.stringify({
          seller_email: sellerEmail,
          title,
          starting_price_cents: Number(startingPriceCents),
          fee_bps: Number(feeBps),
        }),
      });
      setAuction(created);
      setBids([]);
      setSettlement(null);
      setInvoice(null);
      setError(null);
      payAttemptRef.current = null;
    } catch (err) {
      showError(err);
    }
  }

  async function handleBid(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!auction) return;
    try {
      const bid = await apiFetch<BidView>(`/auctions/${auction.id}/bids`, {
        method: 'POST',
        body: JSON.stringify({
          bidder_email: bidderEmail,
          amount_cents: Number(bidAmountCents),
        }),
      });
      setBids((prev) => [...prev, bid]);
      setError(null);
    } catch (err) {
      showError(err);
    }
  }

  async function handleClose(): Promise<void> {
    if (!auction) return;
    try {
      const closed = await apiFetch<AuctionView>(`/auctions/${auction.id}/close`, {
        method: 'POST',
      });
      setAuction(closed);
      setError(null);
    } catch (err) {
      showError(err);
    }
  }

  async function handlePay(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!auction || payInFlightRef.current) return;
    payInFlightRef.current = true;
    setPaySubmitting(true);
    try {
      const amount = Number(payAmountCents);
      let attempt = payAttemptRef.current;
      if (!attempt || attempt.auctionId !== auction.id || attempt.amount !== amount) {
        attempt = { key: crypto.randomUUID(), auctionId: auction.id, amount };
        payAttemptRef.current = attempt;
      }
      const payment = await apiFetch<PaymentResponse>(`/auctions/${auction.id}/payments`, {
        method: 'POST',
        headers: { 'Idempotency-Key': attempt.key },
        body: JSON.stringify({ amount_cents: amount }),
      });
      setSettlement(payment.settlement);
      setInvoice(payment.invoice);
      setAuction((prev) => (prev ? { ...prev, status: payment.status } : prev));
      setError(null);
    } catch (err) {
      showError(err);
    } finally {
      payInFlightRef.current = false;
      setPaySubmitting(false);
    }
  }

  return (
    <main>
      <h1>Money-flow test harness</h1>
      <p data-testid="run-id">test_run_id: {runId}</p>

      {error ? (
        <div>
          <p data-testid="error-code">{error.code}</p>
          <p data-testid="error-message">{error.message}</p>
        </div>
      ) : null}

      <section>
        <h2>Create auction</h2>
        <form onSubmit={handleCreate}>
          <label htmlFor="seller-email">seller_email</label>
          <input
            id="seller-email"
            data-testid="seller-email-input"
            value={sellerEmail}
            onChange={(e) => setSellerEmail(e.target.value)}
          />
          <label htmlFor="auction-title">title</label>
          <input
            id="auction-title"
            data-testid="auction-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <label htmlFor="starting-price">starting_price_cents</label>
          <input
            id="starting-price"
            data-testid="starting-price-input"
            type="number"
            min="0"
            value={startingPriceCents}
            onChange={(e) => setStartingPriceCents(e.target.value)}
          />
          <label htmlFor="fee-bps">fee_bps</label>
          <input
            id="fee-bps"
            data-testid="fee-bps-input"
            type="number"
            min="0"
            value={feeBps}
            onChange={(e) => setFeeBps(e.target.value)}
          />
          <button type="submit" data-testid="create-auction-button">
            Create auction
          </button>
        </form>
      </section>

      {auction ? (
        <section>
          <h2>Auction</h2>
          <p data-testid="auction-id">auction_id: {auction.id}</p>
          <p data-testid="auction-status">status: {auction.status}</p>
          <p data-testid="gross-cents">
            gross_cents: {auction.gross_cents === null ? '-' : auction.gross_cents}
          </p>
          <p data-testid="gross-formatted">
            {auction.gross_cents === null ? '-' : formatCents(auction.gross_cents)}
          </p>

          <h3>Bids</h3>
          <ul data-testid="bids-list">
            {bids.map((bid) => (
              <li key={bid.id} data-testid="bid-item">
                bidder_email: {bid.bidder_email} amount_cents: {bid.amount_cents}
              </li>
            ))}
          </ul>

          <form onSubmit={handleBid}>
            <label htmlFor="bidder-email">bidder_email</label>
            <input
              id="bidder-email"
              data-testid="bidder-email-input"
              value={bidderEmail}
              onChange={(e) => setBidderEmail(e.target.value)}
            />
            <label htmlFor="bid-amount">amount_cents</label>
            <input
              id="bid-amount"
              data-testid="bid-amount-input"
              type="number"
              min="0"
              value={bidAmountCents}
              onChange={(e) => setBidAmountCents(e.target.value)}
            />
            <button type="submit" data-testid="place-bid-button">
              Place bid
            </button>
          </form>

          <button type="button" data-testid="close-button" onClick={handleClose}>
            Close auction
          </button>

          <form onSubmit={handlePay}>
            <label htmlFor="pay-amount">amount_cents</label>
            <input
              id="pay-amount"
              data-testid="pay-amount-input"
              type="number"
              min="0"
              value={payAmountCents}
              onChange={(e) => setPayAmountCents(e.target.value)}
            />
            <button type="submit" data-testid="pay-button" disabled={paySubmitting}>
              Pay
            </button>
          </form>
        </section>
      ) : null}

      {settlement && invoice ? (
        <section data-testid="result-panel">
          <h2>Settlement</h2>
          <p data-testid="settlement-commission-cents">
            commission_cents: {settlement.commission_cents}
          </p>
          <p data-testid="settlement-seller-cents">
            seller_settlement_cents: {settlement.seller_settlement_cents}
          </p>
          <p data-testid="invoice-number">invoice_number: {invoice.invoice_number}</p>
          <p data-testid="invoice-total-cents">
            invoice_total_cents: {invoice.invoice_total_cents}
          </p>
          <p data-testid="invoice-total-formatted">{formatCents(invoice.invoice_total_cents)}</p>
        </section>
      ) : null}
    </main>
  );
}
