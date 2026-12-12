import { defineConfig } from 'vitest/config';

// Three projects: `unit` never needs Postgres; `db` talks to the local database
// directly; `api` drives Fastify via inject() against the same database.
// `npm test` runs all of them. DB/API tests are parallel-safe: each test owns
// a test_run_id.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'db',
          include: ['tests/db/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'api',
          include: ['tests/api/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'recon',
          include: ['tests/recon/**/*.test.ts'],
          testTimeout: 60_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
