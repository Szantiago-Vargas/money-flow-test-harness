import { randomUUID } from 'node:crypto';
import { test as base } from '@playwright/test';
import { createPool } from '../src/db/pool.js';
import { cleanupRun } from '../tests/db/helpers.js';
import type { Pool } from '../tests/db/helpers.js';

export { expect } from '@playwright/test';

/**
 * Deterministic seeded PRNG (mulberry32, same algorithm as tests/support).
 * Identical seed => identical generated data on every run and machine.
 * Isolation in parallel runs does NOT come from this data being unique —
 * it comes from the per-test test_run_id (see docs/e2e-guide.md).
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface DataFactory {
  email(name: string): string;
  title(prefix: string): string;
  amountCents(minInclusive: number, maxInclusive: number): number;
}

export function makeDataFactory(seed: number): DataFactory {
  const rand = mulberry32(seed);
  return {
    email: (name) => `${name}@example.com`,
    title: (prefix) => `${prefix} ${Math.floor(rand() * 1_000_000)}`,
    amountCents: (minInclusive, maxInclusive) =>
      minInclusive + Math.floor(rand() * (maxInclusive - minInclusive + 1)),
  };
}

interface Fixtures {
  runId: string;
  db: Pool;
  data: DataFactory;
}

export const test = base.extend<Fixtures>({
  // Unique per test (worker + uuid). Cleanup deletes ONLY this run's rows,
  // using the existing privileged cleanup helper, after the test finishes
  // (pass or fail).
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring
  runId: async ({}, use, testInfo) => {
    const runId = `e2e-${testInfo.workerIndex}-${randomUUID()}`;
    await use(runId);
    const pool = createPool();
    try {
      await cleanupRun(pool, runId);
    } finally {
      await pool.end();
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring
  db: async ({}, use) => {
    const pool = createPool();
    await use(pool);
    await pool.end();
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring
  data: async ({}, use) => {
    await use(makeDataFactory(42));
  },
});
