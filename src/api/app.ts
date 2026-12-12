import { createHash, randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { MAX_GROSS_CENTS, calcInvoice, calcSettlement } from '../money/index.js';
import { ApiError, mapDbError, notFound } from './errors.js';
import { withTransaction } from './transactions.js';

export interface BuildAppOptions {
  pool: Pool;
  loggerStream?: Writable;
}

interface AuctionRow {
  id: string;
  test_run_id: string;
  seller_email: string;
  title: string;
  status: string;
  fee_bps: number;
  starting_price_cents: number;
  winning_bid_id: string | null;
  gross_cents: number | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface BidRow {
  id: string;
  test_run_id: string;
  auction_id: string;
  bidder_email: string;
  amount_cents: number;
  created_at: Date | string;
}

interface SettlementRow {
  id: string;
  test_run_id: string;
  auction_id: string;
  fee_bps: number;
  gross_cents: number;
  commission_cents: number;
  seller_settlement_cents: number;
  created_at: Date | string;
}

interface InvoiceRow {
  id: string;
  test_run_id: string;
  auction_id: string;
  invoice_number: string;
  gross_cents: number;
  commission_cents: number;
  seller_net_cents: number;
  invoice_total_cents: number;
  created_at: Date | string;
}

interface IdempotencyRow {
  payload_hash: string;
  amount_cents: number;
  resource_type: string | null;
  resource_id: string | null;
}

const AUCTION_COLUMNS =
  'id, test_run_id, seller_email, title, status, fee_bps, starting_price_cents, winning_bid_id, gross_cents, created_at, updated_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toAuctionResponse(row: AuctionRow) {
  return {
    id: row.id,
    test_run_id: row.test_run_id,
    seller_email: row.seller_email,
    title: row.title,
    status: row.status,
    fee_bps: row.fee_bps,
    starting_price_cents: row.starting_price_cents,
    winning_bid_id: row.winning_bid_id,
    gross_cents: row.gross_cents,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

function toBidResponse(row: BidRow) {
  return {
    id: row.id,
    test_run_id: row.test_run_id,
    auction_id: row.auction_id,
    bidder_email: row.bidder_email,
    amount_cents: row.amount_cents,
    created_at: iso(row.created_at),
  };
}

function toSettlementResponse(row: SettlementRow) {
  return {
    id: row.id,
    auction_id: row.auction_id,
    fee_bps: row.fee_bps,
    gross_cents: row.gross_cents,
    commission_cents: row.commission_cents,
    seller_settlement_cents: row.seller_settlement_cents,
  };
}

function toInvoiceResponse(row: InvoiceRow) {
  return {
    id: row.id,
    auction_id: row.auction_id,
    invoice_number: row.invoice_number,
    gross_cents: row.gross_cents,
    commission_cents: row.commission_cents,
    seller_net_cents: row.seller_net_cents,
    invoice_total_cents: row.invoice_total_cents,
  };
}

interface HeaderCarrier {
  headers: Record<string, string | string[] | undefined>;
}

interface ParamsCarrier {
  params: unknown;
}

function headerValue(request: HeaderCarrier, name: string): string | undefined {
  const value = request.headers[name];
  const single = Array.isArray(value) ? value[0] : value;
  return typeof single === 'string' && single.trim().length > 0 ? single.trim() : undefined;
}

function requireTestRunId(request: HeaderCarrier): string {
  const runId = headerValue(request, 'x-test-run-id');
  if (!runId) {
    throw new ApiError(400, 'MISSING_TEST_RUN_ID', 'Header X-Test-Run-Id is required');
  }
  return runId;
}

function requireAuctionId(request: ParamsCarrier): string {
  const { id } = (request.params ?? {}) as { id?: string };
  if (!id || !UUID_RE.test(id)) {
    throw notFound('Auction not found');
  }
  return id;
}

const createAuctionSchema = {
  body: {
    type: 'object',
    required: ['seller_email', 'title', 'starting_price_cents', 'fee_bps'],
    additionalProperties: false,
    properties: {
      seller_email: { type: 'string', minLength: 1, maxLength: 254 },
      title: { type: 'string', minLength: 1, maxLength: 500 },
      starting_price_cents: { type: 'integer', minimum: 0, maximum: MAX_GROSS_CENTS },
      fee_bps: { type: 'integer', minimum: 0, maximum: 10_000 },
    },
  },
} as const;

const createBidSchema = {
  body: {
    type: 'object',
    required: ['bidder_email', 'amount_cents'],
    additionalProperties: false,
    properties: {
      bidder_email: { type: 'string', minLength: 1, maxLength: 254 },
      amount_cents: { type: 'integer', minimum: 0, maximum: MAX_GROSS_CENTS },
    },
  },
} as const;

const createPaymentSchema = {
  body: {
    type: 'object',
    required: ['amount_cents'],
    additionalProperties: false,
    properties: {
      amount_cents: { type: 'integer', minimum: 0, maximum: MAX_GROSS_CENTS },
    },
  },
} as const;

export function buildApp({ pool, loggerStream }: BuildAppOptions): FastifyInstance {
  const app: FastifyInstance = Fastify({
    logController: new LogController({ disableRequestLogging: true }),
    logger: {
      level: 'info',
      ...(loggerStream ? { stream: loggerStream } : {}),
    },
  });

  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send(notFound().toBody());
  });

  app.setErrorHandler((error, request, reply) => {
    const candidate = error as { validation?: unknown };
    const apiError = candidate.validation
      ? mapDbError(new ApiError(400, 'VALIDATION_ERROR', 'Request validation failed'))
      : mapDbError(error);
    request.log.error(
      { event: 'api.error', error_code: apiError.code, status_code: apiError.statusCode },
      'api.error',
    );
    reply.status(apiError.statusCode).send(apiError.toBody());
  });

  app.post('/auctions', { schema: createAuctionSchema }, async (request, reply) => {
    const testRunId = requireTestRunId(request);
    const body = request.body as {
      seller_email: string;
      title: string;
      starting_price_cents: number;
      fee_bps: number;
    };
    // Money rules come only from src/money (fee range, safe-integer ceiling);
    // typed money errors are mapped by the global error handler.
    calcSettlement(body.starting_price_cents, body.fee_bps);
    if (body.starting_price_cents === 0) {
      throw new ApiError(422, 'INVALID_STARTING_PRICE', 'Starting price must be greater than zero');
    }
    const auction = await withTransaction(pool, async (client) => {
      const result = await client.query<AuctionRow>(
        `INSERT INTO auctions (test_run_id, seller_email, title, fee_bps, starting_price_cents)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${AUCTION_COLUMNS}`,
        [testRunId, body.seller_email, body.title, body.fee_bps, body.starting_price_cents],
      );
      return result.rows[0]!;
    });
    request.log.info(
      {
        event: 'auction.created',
        test_run_id: testRunId,
        auction_id: auction.id,
        request_id: request.id,
        starting_price_cents: auction.starting_price_cents,
        fee_bps: auction.fee_bps,
      },
      'auction.created',
    );
    return reply.status(201).send(toAuctionResponse(auction));
  });

  app.post('/auctions/:id/bids', { schema: createBidSchema }, async (request, reply) => {
    const testRunId = requireTestRunId(request);
    const auctionId = requireAuctionId(request);
    const body = request.body as { bidder_email: string; amount_cents: number };
    let bid: BidRow;
    try {
      bid = await withTransaction(pool, async (client) => {
        const auctionResult = await client.query<AuctionRow>(
          `SELECT ${AUCTION_COLUMNS} FROM auctions
           WHERE id = $1 AND test_run_id = $2
           FOR UPDATE`,
          [auctionId, testRunId],
        );
        const auction = auctionResult.rows[0];
        if (!auction) {
          throw notFound('Auction not found');
        }
        if (auction.status !== 'open') {
          throw new ApiError(409, 'AUCTION_NOT_OPEN', 'Auction is not open for bids');
        }
        calcSettlement(body.amount_cents, auction.fee_bps);
        if (body.amount_cents < auction.starting_price_cents) {
          throw new ApiError(422, 'BID_BELOW_STARTING_PRICE', 'Bid is below the starting price');
        }
        const highestResult = await client.query<{ highest: number }>(
          'SELECT COALESCE(MAX(amount_cents), 0) AS highest FROM bids WHERE auction_id = $1',
          [auctionId],
        );
        const highest = Number(highestResult.rows[0]!.highest);
        if (body.amount_cents <= highest) {
          throw new ApiError(
            422,
            'BID_NOT_HIGHER',
            'Bid must be strictly higher than the current highest bid',
          );
        }
        const result = await client.query<BidRow>(
          `INSERT INTO bids (test_run_id, auction_id, bidder_email, amount_cents)
           VALUES ($1, $2, $3, $4)
           RETURNING id, test_run_id, auction_id, bidder_email, amount_cents, created_at`,
          [testRunId, auctionId, body.bidder_email, body.amount_cents],
        );
        return result.rows[0]!;
      });
    } catch (error) {
      const mapped = mapDbError(error);
      if (mapped.statusCode === 409 || mapped.statusCode === 422) {
        request.log.info(
          {
            event: 'bid.rejected',
            test_run_id: testRunId,
            auction_id: auctionId,
            request_id: request.id,
            amount_cents: body.amount_cents,
            error_code: mapped.code,
          },
          'bid.rejected',
        );
      }
      throw mapped;
    }
    request.log.info(
      {
        event: 'bid.accepted',
        test_run_id: testRunId,
        auction_id: auctionId,
        bid_id: bid.id,
        request_id: request.id,
        amount_cents: bid.amount_cents,
      },
      'bid.accepted',
    );
    return reply.status(201).send(toBidResponse(bid));
  });

  app.post('/auctions/:id/close', async (request, reply) => {
    const testRunId = requireTestRunId(request);
    const auctionId = requireAuctionId(request);
    const auction = await withTransaction(pool, async (client) => {
      const auctionResult = await client.query<AuctionRow>(
        `SELECT ${AUCTION_COLUMNS} FROM auctions
         WHERE id = $1 AND test_run_id = $2
         FOR UPDATE`,
        [auctionId, testRunId],
      );
      const current = auctionResult.rows[0];
      if (!current) {
        throw notFound('Auction not found');
      }
      if (current.status !== 'open') {
        throw new ApiError(409, 'AUCTION_NOT_OPEN', 'Auction is not open');
      }
      const winnerResult = await client.query<BidRow>(
        `SELECT id, test_run_id, auction_id, bidder_email, amount_cents, created_at
         FROM bids
         WHERE auction_id = $1
         ORDER BY amount_cents DESC, created_at ASC, id ASC
         LIMIT 1`,
        [auctionId],
      );
      const winner = winnerResult.rows[0];
      if (!winner) {
        throw new ApiError(409, 'NO_BIDS', 'Cannot close an auction without bids');
      }
      const result = await client.query<AuctionRow>(
        `UPDATE auctions
         SET status = 'closed', winning_bid_id = $3, gross_cents = $4
         WHERE id = $1 AND test_run_id = $2
         RETURNING ${AUCTION_COLUMNS}`,
        [auctionId, testRunId, winner.id, winner.amount_cents],
      );
      return result.rows[0]!;
    });
    request.log.info(
      {
        event: 'auction.closed',
        test_run_id: testRunId,
        auction_id: auction.id,
        request_id: request.id,
        gross_cents: auction.gross_cents,
        winning_bid_id: auction.winning_bid_id,
      },
      'auction.closed',
    );
    return reply.status(200).send(toAuctionResponse(auction));
  });

  app.post('/auctions/:id/payments', { schema: createPaymentSchema }, async (request, reply) => {
    const testRunId = requireTestRunId(request);
    const auctionId = requireAuctionId(request);
    const idempotencyKey = headerValue(request, 'idempotency-key');
    if (!idempotencyKey) {
      throw new ApiError(400, 'MISSING_IDEMPOTENCY_KEY', 'Header Idempotency-Key is required');
    }
    const body = request.body as { amount_cents: number };
    // The auction id is part of the canonical payload: the same key + same
    // amount on a DIFFERENT auction is a payload conflict by design.
    const payloadHash = createHash('sha256')
      .update(JSON.stringify({ auction_id: auctionId, amount_cents: body.amount_cents }))
      .digest('hex');

    let outcome: {
      replayed: boolean;
      body: {
        auction_id: string;
        status: string;
        settlement: ReturnType<typeof toSettlementResponse>;
        invoice: ReturnType<typeof toInvoiceResponse>;
      };
    };
    try {
      outcome = await withTransaction(pool, async (client) => {
        // Step 1 (inside the transaction): claim the key. At READ COMMITTED a
        // concurrent identical claim blocks on the UNIQUE index until this
        // transaction commits or rolls back; the separate SELECT below then
        // sees the winner's committed row. See docs/api-contract.md.
        // Reserve the settlement id in the idempotency row at claim time so
        // a later replay can locate the settlement via resource_id.
        const settlementId = randomUUID();
        const claim = await client.query<{ id: string }>(
          `INSERT INTO idempotency_keys
             (test_run_id, idempotency_key, operation, payload_hash, amount_cents, resource_type, resource_id)
           VALUES ($1, $2, 'payment', $3, $4, 'settlement', $5)
           ON CONFLICT (test_run_id, idempotency_key) DO NOTHING
           RETURNING id`,
          [testRunId, idempotencyKey, payloadHash, body.amount_cents, settlementId],
        );

        if (claim.rows.length === 0) {
          const existingResult = await client.query<IdempotencyRow>(
            `SELECT payload_hash, amount_cents, resource_type, resource_id
             FROM idempotency_keys
             WHERE test_run_id = $1 AND idempotency_key = $2`,
            [testRunId, idempotencyKey],
          );
          const existing = existingResult.rows[0];
          if (!existing) {
            // Defensive: ON CONFLICT DO NOTHING returning no row implies a
            // committed row exists for this (test_run_id, key) at READ
            // COMMITTED; reaching here would mean inconsistent state.
            throw new ApiError(500, 'INTERNAL_ERROR', 'Internal server error');
          }
          if (existing.payload_hash !== payloadHash) {
            throw new ApiError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency key already used with a different payload',
            );
          }
          const settlementResult = await client.query<SettlementRow>(
            'SELECT * FROM settlements WHERE id = $1 AND test_run_id = $2',
            [existing.resource_id, testRunId],
          );
          const settlement = settlementResult.rows[0];
          // Defensive check: with auction_id inside the payload hash, a
          // cross-auction mismatch should already have failed above. This
          // backstop guarantees a replay can never return another
          // auction's settlement.
          if (!settlement || settlement.auction_id !== auctionId) {
            throw new ApiError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency key already used for another auction',
            );
          }
          const invoiceResult = await client.query<InvoiceRow>(
            'SELECT * FROM invoices WHERE auction_id = $1 AND test_run_id = $2',
            [auctionId, testRunId],
          );
          const invoice = invoiceResult.rows[0];
          if (!invoice) {
            throw new ApiError(500, 'INTERNAL_ERROR', 'Internal server error');
          }
          return {
            replayed: true,
            body: {
              auction_id: auctionId,
              status: 'settled',
              settlement: toSettlementResponse(settlement),
              invoice: toInvoiceResponse(invoice),
            },
          };
        }

        // Step 2: new key. Lock the auction row (scoped to this run).
        const auctionResult = await client.query<AuctionRow>(
          `SELECT ${AUCTION_COLUMNS} FROM auctions
           WHERE id = $1 AND test_run_id = $2
           FOR UPDATE`,
          [auctionId, testRunId],
        );
        const auction = auctionResult.rows[0];
        if (!auction) {
          throw notFound('Auction not found');
        }
        if (auction.status === 'open') {
          throw new ApiError(409, 'AUCTION_NOT_CLOSED', 'Auction must be closed before payment');
        }
        if (auction.status === 'settled') {
          throw new ApiError(409, 'ALREADY_SETTLED', 'Auction has already been settled');
        }
        if (auction.status !== 'closed' || auction.gross_cents === null) {
          throw new ApiError(409, 'AUCTION_NOT_CLOSED', 'Auction must be closed before payment');
        }
        if (body.amount_cents !== auction.gross_cents) {
          throw new ApiError(
            422,
            'AMOUNT_MISMATCH',
            'Payment amount must equal the auction gross amount',
          );
        }

        const settlement = calcSettlement(auction.gross_cents, auction.fee_bps);
        const invoice = calcInvoice(auction.gross_cents, auction.fee_bps);

        const settlementResult = await client.query<SettlementRow>(
          `INSERT INTO settlements
             (id, test_run_id, auction_id, fee_bps, gross_cents, commission_cents, seller_settlement_cents)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            settlementId,
            testRunId,
            auctionId,
            auction.fee_bps,
            settlement.grossCents,
            settlement.commissionCents,
            settlement.sellerSettlementCents,
          ],
        );
        const invoiceResult = await client.query<InvoiceRow>(
          `INSERT INTO invoices
             (test_run_id, auction_id, invoice_number, gross_cents, commission_cents, seller_net_cents, invoice_total_cents)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            testRunId,
            auctionId,
            `INV-${auctionId}`,
            invoice.grossCents,
            invoice.commissionCents,
            invoice.sellerNetCents,
            invoice.invoiceTotalCents,
          ],
        );
        await client.query(
          `UPDATE auctions SET status = 'settled' WHERE id = $1 AND test_run_id = $2`,
          [auctionId, testRunId],
        );

        return {
          replayed: false,
          body: {
            auction_id: auctionId,
            status: 'settled',
            settlement: toSettlementResponse(settlementResult.rows[0]!),
            invoice: toInvoiceResponse(invoiceResult.rows[0]!),
          },
        };
      });
    } catch (error) {
      const mapped = mapDbError(error);
      if (
        mapped.code === 'IDEMPOTENCY_CONFLICT' ||
        mapped.code === 'ALREADY_SETTLED' ||
        mapped.code === 'SETTLEMENT_CONFLICT'
      ) {
        request.log.info(
          {
            event: 'payment.conflict',
            test_run_id: testRunId,
            auction_id: auctionId,
            request_id: request.id,
            amount_cents: body.amount_cents,
            error_code: mapped.code,
          },
          'payment.conflict',
        );
      }
      throw mapped;
    }

    if (outcome.replayed) {
      request.log.info(
        {
          event: 'payment.replayed',
          test_run_id: testRunId,
          auction_id: auctionId,
          request_id: request.id,
          gross_cents: outcome.body.settlement.gross_cents,
          commission_cents: outcome.body.settlement.commission_cents,
          seller_settlement_cents: outcome.body.settlement.seller_settlement_cents,
        },
        'payment.replayed',
      );
      reply.header('Idempotent-Replay', 'true');
      return reply.status(200).send(outcome.body);
    }

    request.log.info(
      {
        event: 'payment.settled',
        test_run_id: testRunId,
        auction_id: auctionId,
        request_id: request.id,
        gross_cents: outcome.body.settlement.gross_cents,
        commission_cents: outcome.body.settlement.commission_cents,
        seller_settlement_cents: outcome.body.settlement.seller_settlement_cents,
      },
      'payment.settled',
    );
    return reply.status(201).send(outcome.body);
  });

  app.get('/auctions/:id', async (request, reply) => {
    const testRunId = requireTestRunId(request);
    const auctionId = requireAuctionId(request);
    const auctionResult = await pool.query<AuctionRow>(
      `SELECT ${AUCTION_COLUMNS} FROM auctions WHERE id = $1 AND test_run_id = $2`,
      [auctionId, testRunId],
    );
    const auction = auctionResult.rows[0];
    if (!auction) {
      throw notFound('Auction not found');
    }
    const bidsResult = await pool.query<BidRow>(
      `SELECT id, test_run_id, auction_id, bidder_email, amount_cents, created_at
       FROM bids WHERE auction_id = $1 AND test_run_id = $2
       ORDER BY created_at ASC, id ASC`,
      [auctionId, testRunId],
    );
    const settlementResult = await pool.query<SettlementRow>(
      'SELECT * FROM settlements WHERE auction_id = $1 AND test_run_id = $2',
      [auctionId, testRunId],
    );
    const invoiceResult = await pool.query<InvoiceRow>(
      'SELECT * FROM invoices WHERE auction_id = $1 AND test_run_id = $2',
      [auctionId, testRunId],
    );
    const settlement = settlementResult.rows[0];
    const invoice = invoiceResult.rows[0];
    return reply.status(200).send({
      ...toAuctionResponse(auction),
      bids: bidsResult.rows.map(toBidResponse),
      settlement: settlement ? toSettlementResponse(settlement) : null,
      invoice: invoice ? toInvoiceResponse(invoice) : null,
    });
  });

  return app;
}
