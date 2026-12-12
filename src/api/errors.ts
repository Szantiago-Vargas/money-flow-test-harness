import {
  AmountTooLargeError,
  InvalidAmountError,
  InvalidFeeBpsError,
  MoneyError,
} from '../money/index.js';

/**
 * Stable, machine-readable API error model: every error response is
 * `{ error: { code, message } }`. Messages are safe, human-readable text;
 * they never contain SQL, constraint names, or driver details.
 */
export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
  }

  toBody(): { error: { code: string; message: string } } {
    return { error: { code: this.code, message: this.message } };
  }
}

export function validationError(message = 'Request validation failed'): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message);
}

export function notFound(message = 'Resource not found'): ApiError {
  return new ApiError(404, 'NOT_FOUND', message);
}

interface PgErrorShape {
  code?: unknown;
  constraint?: unknown;
  message?: unknown;
}

/**
 * Map known PostgreSQL errors (by constraint name, see migration 004) and
 * money-module typed errors to stable ApiErrors. Anything unexpected
 * becomes a sanitized 500 whose body never leaks SQL text. Note that
 * `settlements_auction_id_key` deliberately maps to SETTLEMENT_CONFLICT,
 * which is observably different from ALREADY_SETTLED: the API's row lock
 * should make the unique violation unreachable, so if it ever surfaces,
 * tests can tell the lock was bypassed.
 */
export function mapDbError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (error instanceof AmountTooLargeError) {
    return new ApiError(422, 'AMOUNT_TOO_LARGE', 'Amount exceeds the maximum allowed value');
  }
  if (error instanceof InvalidAmountError) {
    return new ApiError(
      422,
      'INVALID_AMOUNT',
      'Amount must be a non-negative integer number of cents',
    );
  }
  if (error instanceof InvalidFeeBpsError) {
    return new ApiError(422, 'INVALID_FEE_BPS', 'fee_bps must be an integer between 0 and 10000');
  }
  if (error instanceof MoneyError) {
    return new ApiError(422, 'INVALID_MONEY', 'Invalid money value');
  }

  const pgError = error as PgErrorShape;
  const pgCode = typeof pgError?.code === 'string' ? pgError.code : '';
  const constraint = typeof pgError?.constraint === 'string' ? pgError.constraint : '';

  if (pgCode === '23505') {
    switch (constraint) {
      case 'settlements_auction_id_key':
        return new ApiError(
          409,
          'SETTLEMENT_CONFLICT',
          'A settlement already exists for this auction',
        );
      case 'invoices_auction_id_key':
        return new ApiError(409, 'INVOICE_CONFLICT', 'An invoice already exists for this auction');
      case 'idempotency_keys_test_run_id_idempotency_key_key':
        return new ApiError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key already used with a different payload',
        );
      default:
        return new ApiError(409, 'CONFLICT', 'Resource already exists');
    }
  }

  if (pgCode === '23514') {
    switch (constraint) {
      case 'settlements_conservation_check':
        return new ApiError(
          422,
          'SETTLEMENT_CONSERVATION_VIOLATION',
          'Settlement amounts do not conserve the gross amount',
        );
      case 'invoices_total_equals_gross_check':
        return new ApiError(
          422,
          'INVOICE_TOTAL_VIOLATION',
          'Invoice total must equal the gross amount',
        );
      case 'invoices_breakdown_check':
        return new ApiError(
          422,
          'INVOICE_BREAKDOWN_VIOLATION',
          'Invoice breakdown must add up to the gross amount',
        );
      case 'auctions_seller_email_check':
      case 'bids_bidder_email_check':
        return new ApiError(422, 'INVALID_EMAIL', 'Email must be a synthetic @example.com address');
      case 'auctions_non_open_requires_winner_check':
        return new ApiError(
          409,
          'INVALID_AUCTION_STATE',
          'Auction state does not allow this operation',
        );
      case 'auctions_open_no_winner_check':
        return new ApiError(
          409,
          'INVALID_AUCTION_STATE',
          'Auction state does not allow this operation',
        );
      case 'auctions_status_check':
        return new ApiError(422, 'INVALID_STATUS', 'Invalid auction status');
      default:
        return new ApiError(422, 'CONSTRAINT_VIOLATION', 'Request violates a data constraint');
    }
  }

  if (pgCode === '23503') {
    return new ApiError(422, 'REFERENCE_VIOLATION', 'Referenced resource does not exist');
  }

  if (pgCode === '22P02') {
    return validationError('Malformed identifier');
  }

  return new ApiError(500, 'INTERNAL_ERROR', 'Internal server error');
}
