import { describe, expect, it } from 'vitest';
import {
  AmountTooLargeError,
  InvalidAmountError,
  InvalidFeeBpsError,
  MAX_GROSS_CENTS,
  calcCommissionCents,
  calcInvoice,
  calcSettlement,
} from '../../src/money/money.js';
import { BOUNDARY_CASES } from '../support/cases.js';
import { generateMoneyCases } from '../support/prng.js';

describe('calcCommissionCents — boundary values', () => {
  it('returns 0 for a 0-cent gross at any fee', () => {
    expect(calcCommissionCents(0, 0)).toBe(0);
    expect(calcCommissionCents(0, 10_000)).toBe(0);
  });

  it('handles 1 cent', () => {
    expect(calcCommissionCents(1, 0)).toBe(0);
    expect(calcCommissionCents(1, 10_000)).toBe(1);
  });

  it('rounds an exact .5 up (gross 50 at 100 bps = 0.5 cents -> 1)', () => {
    expect(calcCommissionCents(50, 100)).toBe(1);
    expect(calcCommissionCents(49, 100)).toBe(0);
    expect(calcCommissionCents(51, 100)).toBe(1);
    expect(calcCommissionCents(150, 100)).toBe(2);
  });

  it('rounds 1 cent at 5000 bps (0.5) up to 1', () => {
    expect(calcCommissionCents(1, 5_000)).toBe(1);
  });

  it('returns 0 commission at fee 0 bps', () => {
    expect(calcCommissionCents(999_999, 0)).toBe(0);
  });

  it('returns the whole gross at fee 10_000 bps', () => {
    expect(calcCommissionCents(999_999, 10_000)).toBe(999_999);
  });

  it('accepts the maximum allowed gross', () => {
    expect(calcCommissionCents(MAX_GROSS_CENTS, 10_000)).toBe(MAX_GROSS_CENTS);
    expect(calcCommissionCents(MAX_GROSS_CENTS, 5_000)).toBe(50_000_000_000);
    expect(calcCommissionCents(MAX_GROSS_CENTS, 0)).toBe(0);
  });
});

describe('calcCommissionCents — invalid input throws typed errors', () => {
  it('throws AmountTooLargeError just above the maximum gross', () => {
    expect(() => calcCommissionCents(MAX_GROSS_CENTS + 1, 100)).toThrow(AmountTooLargeError);
  });

  it('throws InvalidAmountError for negative gross', () => {
    expect(() => calcCommissionCents(-1, 100)).toThrow(InvalidAmountError);
  });

  it('throws InvalidAmountError for float gross', () => {
    expect(() => calcCommissionCents(10.5, 100)).toThrow(InvalidAmountError);
  });

  it('throws InvalidAmountError for NaN and Infinity gross', () => {
    expect(() => calcCommissionCents(Number.NaN, 100)).toThrow(InvalidAmountError);
    expect(() => calcCommissionCents(Number.POSITIVE_INFINITY, 100)).toThrow(InvalidAmountError);
  });

  it('throws InvalidFeeBpsError for fee_bps below 0 and above 10_000', () => {
    expect(() => calcCommissionCents(100, -1)).toThrow(InvalidFeeBpsError);
    expect(() => calcCommissionCents(100, 10_001)).toThrow(InvalidFeeBpsError);
  });

  it('throws InvalidFeeBpsError for float and NaN fee_bps', () => {
    expect(() => calcCommissionCents(100, 1.5)).toThrow(InvalidFeeBpsError);
    expect(() => calcCommissionCents(100, Number.NaN)).toThrow(InvalidFeeBpsError);
  });

  it('rejects negative zero for gross and for fee_bps (single canonical zero)', () => {
    expect(() => calcCommissionCents(-0, 100)).toThrow(InvalidAmountError);
    expect(() => calcCommissionCents(100, -0)).toThrow(InvalidFeeBpsError);
    expect(() => calcSettlement(-0, 100)).toThrow(InvalidAmountError);
    // Positive zero is of course fine.
    expect(calcCommissionCents(0, 0)).toBe(0);
  });
});

/**
 * Hand-computed golden values (worked out by hand / decimal arithmetic,
 * not by running the implementation): expected = round_half_up(gross*fee/10_000).
 */
const GOLDEN_CASES: Array<{ grossCents: number; feeBps: number; expected: number }> = [
  { grossCents: 0, feeBps: 9_999, expected: 0 },
  { grossCents: 1, feeBps: 5_000, expected: 1 }, // 0.5 -> 1
  { grossCents: 3, feeBps: 1_666, expected: 0 }, // 0.4998 -> 0
  { grossCents: 3, feeBps: 3_333, expected: 1 }, // 0.9999 -> 1
  { grossCents: 7, feeBps: 1_429, expected: 1 }, // 1.0003 -> 1
  { grossCents: 49, feeBps: 100, expected: 0 }, // 0.49 -> 0
  { grossCents: 50, feeBps: 100, expected: 1 }, // 0.50 -> 1
  { grossCents: 999, feeBps: 333, expected: 33 }, // 33.2667 -> 33
  { grossCents: 10_000, feeBps: 250, expected: 250 }, // exactly 250
  { grossCents: 12_345, feeBps: 678, expected: 837 }, // 836.991 -> 837
  { grossCents: 100_000_000_000, feeBps: 9_999, expected: 99_990_000_000 },
];

describe('calcCommissionCents — hand-computed golden table', () => {
  it.each(GOLDEN_CASES)(
    'gross=$grossCents fee_bps=$feeBps -> $expected',
    ({ grossCents, feeBps, expected }) => {
      expect(calcCommissionCents(grossCents, feeBps)).toBe(expected);
    },
  );
});

describe('calcSettlement / calcInvoice — conservation', () => {
  it('splits gross at fee 0 (seller keeps everything)', () => {
    expect(calcSettlement(1_234, 0)).toEqual({
      grossCents: 1_234,
      commissionCents: 0,
      sellerSettlementCents: 1_234,
    });
  });

  it('splits gross at fee 10_000 (commission keeps everything)', () => {
    expect(calcSettlement(1_234, 10_000)).toEqual({
      grossCents: 1_234,
      commissionCents: 1_234,
      sellerSettlementCents: 0,
    });
  });

  it('always produces invoice_total === gross with the same split', () => {
    const invoice = calcInvoice(10_001, 250);
    expect(invoice.invoiceTotalCents).toBe(10_001);
    expect(invoice.grossCents).toBe(10_001);
    expect(invoice.commissionCents + invoice.sellerNetCents).toBe(10_001);
    const settlement = calcSettlement(10_001, 250);
    expect(invoice.commissionCents).toBe(settlement.commissionCents);
    expect(invoice.sellerNetCents).toBe(settlement.sellerSettlementCents);
  });
});

describe('money invariants over generated cases (seeded PRNG, fixed seed)', () => {
  const cases = [...BOUNDARY_CASES, ...generateMoneyCases(42, 2_000, MAX_GROSS_CENTS)];

  it('conserves every cent over 2,000+ generated cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(2_000);
    for (const { grossCents, feeBps } of cases) {
      const settlement = calcSettlement(grossCents, feeBps);
      const invoice = calcInvoice(grossCents, feeBps);

      expect(settlement.grossCents).toBe(grossCents);
      expect(settlement.grossCents).toBe(
        settlement.commissionCents + settlement.sellerSettlementCents,
      );
      expect(settlement.commissionCents).toBeGreaterThanOrEqual(0);
      expect(settlement.sellerSettlementCents).toBeGreaterThanOrEqual(0);
      expect(settlement.commissionCents).toBeLessThanOrEqual(grossCents);

      expect(invoice.invoiceTotalCents).toBe(grossCents);
      expect(invoice.grossCents).toBe(invoice.commissionCents + invoice.sellerNetCents);
      expect(invoice.commissionCents).toBe(settlement.commissionCents);
    }
  });

  it('commission matches an independent BigInt oracle for every case', () => {
    // Independent of the implementation on purpose: BigInt arithmetic with
    // truncating division (== floor for non-negative operands), instead of
    // repeating the same Math.floor expression the code under test uses.
    for (const { grossCents, feeBps } of cases) {
      const expected = Number((BigInt(grossCents) * BigInt(feeBps) + 5_000n) / 10_000n);
      expect(calcCommissionCents(grossCents, feeBps)).toBe(expected);
    }
  });

  it('commission is within half a cent of the exact value and bounded by gross', () => {
    for (const { grossCents, feeBps } of cases) {
      const commission = calcCommissionCents(grossCents, feeBps);
      // 0 <= commission <= gross
      expect(commission).toBeGreaterThanOrEqual(0);
      expect(commission).toBeLessThanOrEqual(grossCents);
      // |commission*10_000 - gross*fee_bps| <= 5_000 (half a cent, scaled).
      // A plain floor/truncation bug breaks this whenever the exact value
      // has a fractional part above .5 — unlike a conservation identity.
      expect(Math.abs(commission * 10_000 - grossCents * feeBps)).toBeLessThanOrEqual(5_000);
    }
  });

  it('commission is monotonic non-decreasing in gross and in fee_bps', () => {
    for (const { grossCents, feeBps } of cases) {
      const base = calcCommissionCents(grossCents, feeBps);
      if (grossCents < MAX_GROSS_CENTS) {
        expect(calcCommissionCents(grossCents + 1, feeBps)).toBeGreaterThanOrEqual(base);
      }
      if (feeBps < 10_000) {
        expect(calcCommissionCents(grossCents, feeBps + 1)).toBeGreaterThanOrEqual(base);
      }
    }
  });
});
