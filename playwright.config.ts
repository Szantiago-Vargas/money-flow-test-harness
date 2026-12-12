import { defineConfig, devices } from '@playwright/test';

/**
 * E2E runs against the real stack: Vite UI (5173, /api proxied to the API)
 * plus the Fastify API server (3100) against the local PostgreSQL.
 *
 * Postgres-unreachable handling: src/api/server.ts connects to PostgreSQL
 * BEFORE listening and exits immediately with a clear FATAL message
 * ("start it with npm run db:up ..."), so a missing database surfaces as a
 * fast, readable webServer startup failure instead of a generic timeout.
 * In CI, reuseExistingServer is false: both servers always start fresh.
 */
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  forbidOnly: !!process.env.CI,
  // Fewer workers than CPU cores: 14 parallel real browsers starve each
  // other on small machines and tests die by timeout, not by assertion.
  workers: process.env.CI ? 2 : 4,
  // 60s per test: cold tsx/Vite starts plus several real-browser workers
  // under load can legitimately take far longer than the 30s default here,
  // and a timeout failure would mask the real assertion. This is a bound,
  // not a sleep — assertions inside remain web-first and fast.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: [['html', { open: 'never' }]],
  outputDir: 'test-results',
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
  webServer: [
    {
      command: 'npm run dev:api',
      port: 3100,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: 'npm run dev:ui',
      url: 'http://localhost:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
});
