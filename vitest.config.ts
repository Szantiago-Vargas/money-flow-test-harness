import { defineConfig } from 'vitest/config';

// Two projects: `unit` never needs Postgres; `db` talks to the local database.
// `npm test` runs both. DB tests are parallel-safe: each test owns a test_run_id.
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
    ],
  },
});
