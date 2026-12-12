import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_GROSS_CENTS, calcCommissionCents } from '../../src/money/money.js';
import { BOUNDARY_CASES } from '../support/cases.js';
import { generateMoneyCases } from '../support/prng.js';
import { createPool, type Pool } from './helpers.js';

let pool: Pool;

beforeAll(() => {
  pool = createPool();
});

afterAll(async () => {
  await pool.end();
});

interface CommissionRow {
  commission_cents: number;
}

async function sqlCommission(grossCents: number, feeBps: number): Promise<number> {
  const result = await pool.query<CommissionRow>(
    'SELECT calc_commission_cents($1::bigint, $2::int) AS commission_cents',
    [grossCents, feeBps],
  );
  return result.rows[0]!.commission_cents;
}

describe('SQL calc_commission_cents parity with TypeScript', () => {
  it('matches calcCommissionCents on every boundary case', async () => {
    for (const { grossCents, feeBps } of BOUNDARY_CASES) {
      const expected = calcCommissionCents(grossCents, feeBps);
      await expect(sqlCommission(grossCents, feeBps)).resolves.toBe(expected);
    }
  });

  it('matches calcCommissionCents on 1,200+ seeded cases (fixed seed)', async () => {
    const cases = generateMoneyCases(7, 1_200, MAX_GROSS_CENTS);
    expect(cases.length).toBeGreaterThanOrEqual(1_000);
    for (const { grossCents, feeBps } of cases) {
      const expected = calcCommissionCents(grossCents, feeBps);
      const actual = await sqlCommission(grossCents, feeBps);
      expect(actual).toBe(expected);
    }
  });

  it('rejects a gross above MAX_GROSS_CENTS (same guard as TypeScript)', async () => {
    await expect(sqlCommission(MAX_GROSS_CENTS + 1, 100)).rejects.toThrow(
      /calc_commission_cents: gross_cents 100000000001 out of range \[0, 100000000000\]/,
    );
  });
});
