import { MAX_GROSS_CENTS } from '../../src/money/money.js';
import type { MoneyCase } from './prng.js';

/**
 * Boundary values shared by the unit tests and the SQL parity test,
 * so both implementations are checked against exactly the same inputs.
 *
 * Note on the .5 rounding boundary: gross=50, fee=100 bps gives
 * 50*100/10_000 = 0.5 cents exactly, which round-half-up must send to 1.
 */
export const BOUNDARY_CASES: MoneyCase[] = [
  { grossCents: 0, feeBps: 0 },
  { grossCents: 0, feeBps: 10_000 },
  { grossCents: 1, feeBps: 0 },
  { grossCents: 1, feeBps: 5_000 }, // 0.5 -> 1 (half rounds up)
  { grossCents: 1, feeBps: 10_000 },
  { grossCents: 49, feeBps: 100 }, // 0.49 -> 0
  { grossCents: 50, feeBps: 100 }, // 0.50 -> 1 (half rounds up)
  { grossCents: 51, feeBps: 100 }, // 0.51 -> 1
  { grossCents: 150, feeBps: 100 }, // 1.50 -> 2
  { grossCents: 250, feeBps: 100 }, // 2.50 -> 3
  { grossCents: 999_999, feeBps: 0 },
  { grossCents: 999_999, feeBps: 10_000 },
  { grossCents: MAX_GROSS_CENTS, feeBps: 0 },
  { grossCents: MAX_GROSS_CENTS, feeBps: 5_000 },
  { grossCents: MAX_GROSS_CENTS, feeBps: 10_000 },
];
