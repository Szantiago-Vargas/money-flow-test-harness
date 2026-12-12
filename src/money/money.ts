/**
 * Pure money module — no I/O, no database, no floats for money.
 *
 * Contract (see docs/money-contract.md):
 * - All amounts are integer cents (USD minor units), named `*_cents`.
 * - Fees are integer basis points: `fee_bps` in [0, 10_000] (100 bps = 1%).
 * - Rounding: round-half-up, integer arithmetic only:
 *     commission_cents = floor((gross_cents * fee_bps + 5_000) / 10_000)
 *   Adding half the divisor (5_000) before floor-division implements
 *   round-half-up for non-negative integers without ever using floats.
 * - Safe-integer guard: gross_cents is capped at MAX_GROSS_CENTS so that
 *   gross_cents * fee_bps + 5_000 (max fee_bps = 10_000) stays below
 *   Number.MAX_SAFE_INTEGER (9_007_199_254_740_991):
 *     100_000_000_000 * 10_000 + 5_000 = 1_000_000_000_005_000  (< 2^53 - 1)
 * - Conservation: gross_cents === commission_cents + seller_settlement_cents.
 *   Invoice: invoice_total_cents === gross_cents, split as
 *   commission_cents + seller_net_cents.
 * - Inputs must be non-negative integers. Negatives, floats, NaN and
 *   out-of-range fees throw typed errors. Negative zero (-0) is also
 *   rejected: amounts have a single canonical zero, and a stray -0 coming
 *   out of someone's arithmetic is a caller bug worth surfacing loudly
 *   (Object.is(-0, 0) is false, so letting it through would poison equality).
 */

/** Maximum gross amount in cents ($1,000,000,000.00). See header for the proof. */
export const MAX_GROSS_CENTS = 100_000_000_000;

export const MAX_FEE_BPS = 10_000;

/** Base class for every error thrown by this module. */
export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** A gross/amount value was negative, non-integer, NaN, or not a number. */
export class InvalidAmountError extends MoneyError {}

/** A gross amount exceeded MAX_GROSS_CENTS (would risk safe-integer overflow). */
export class AmountTooLargeError extends MoneyError {}

/** fee_bps was not an integer in [0, 10_000]. */
export class InvalidFeeBpsError extends MoneyError {}

interface MoneyInput {
  grossCents: number;
  feeBps: number;
}

export interface Settlement {
  grossCents: number;
  commissionCents: number;
  sellerSettlementCents: number;
}

export interface Invoice {
  grossCents: number;
  commissionCents: number;
  sellerNetCents: number;
  invoiceTotalCents: number;
}

function assertValidGrossCents(grossCents: number): void {
  if (
    typeof grossCents !== 'number' ||
    !Number.isInteger(grossCents) ||
    grossCents < 0 ||
    Object.is(grossCents, -0)
  ) {
    throw new InvalidAmountError(
      `gross_cents must be a non-negative integer number of cents, got: ${String(grossCents)}`,
    );
  }
  if (grossCents > MAX_GROSS_CENTS) {
    throw new AmountTooLargeError(
      `gross_cents ${grossCents} exceeds MAX_GROSS_CENTS (${MAX_GROSS_CENTS}); ` +
        'larger values could overflow Number.MAX_SAFE_INTEGER in the commission formula',
    );
  }
}

function assertValidFeeBps(feeBps: number): void {
  if (
    typeof feeBps !== 'number' ||
    !Number.isInteger(feeBps) ||
    feeBps < 0 ||
    feeBps > MAX_FEE_BPS ||
    Object.is(feeBps, -0)
  ) {
    throw new InvalidFeeBpsError(
      `fee_bps must be an integer in [0, ${MAX_FEE_BPS}], got: ${String(feeBps)}`,
    );
  }
}

function assertValidInput({ grossCents, feeBps }: MoneyInput): void {
  assertValidGrossCents(grossCents);
  assertValidFeeBps(feeBps);
}

/**
 * Commission in cents: round_half_up(gross_cents * fee_bps / 10_000),
 * computed with integer arithmetic only.
 */
export function calcCommissionCents(grossCents: number, feeBps: number): number {
  assertValidInput({ grossCents, feeBps });
  return Math.floor((grossCents * feeBps + 5_000) / 10_000);
}

/** Settlement split. Invariant: gross === commission + seller settlement. */
export function calcSettlement(grossCents: number, feeBps: number): Settlement {
  const commissionCents = calcCommissionCents(grossCents, feeBps);
  return Object.freeze({
    grossCents,
    commissionCents,
    sellerSettlementCents: grossCents - commissionCents,
  });
}

/**
 * Invoice for a settled gross amount.
 * Invariants: invoice_total === gross, and gross === commission + seller_net.
 */
export function calcInvoice(grossCents: number, feeBps: number): Invoice {
  const commissionCents = calcCommissionCents(grossCents, feeBps);
  return Object.freeze({
    grossCents,
    commissionCents,
    sellerNetCents: grossCents - commissionCents,
    invoiceTotalCents: grossCents,
  });
}
