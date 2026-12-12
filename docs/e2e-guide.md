# E2E guide (Playwright)

Real-browser tests drive the minimal React UI through the full money flow
(publish → bid → close → pay) and then verify PostgreSQL directly. The UI
never computes money: it displays integer cents returned by the API, and
tests assert those displayed integers equal the API and DB values.

## Running

```bash
cp .env.example .env
npm ci
npm run e2e:install     # downloads Chromium + Firefox builds (once)
npm run db:up           # PostgreSQL 16 on localhost:5433
npm run db:migrate
npm run test:e2e        # both browsers (chromium + firefox)
npm run test:e2e:chromium
npm run test:e2e:firefox
```

`playwright.config.ts` starts both servers itself via `webServer`:
`npm run dev:api` (Fastify on port **3100**) and `npm run dev:ui` (Vite on
5173, proxying `/api` → `localhost:3100` with the prefix rewritten away).
`reuseExistingServer` is `!process.env.CI`: locally a server you already
started is reused; in CI both always start fresh.

If PostgreSQL is unreachable, the API fails fast: `src/api/server.ts`
connects to the database before listening and exits immediately with
`FATAL: PostgreSQL unreachable at <host>:<port>/<db>. Start it with
npm run db:up ...` — Playwright then reports that startup failure with the
message attached, instead of hanging until a generic webServer timeout.
(Port 3100 rather than 3000 because 3000 is frequently taken by other local
projects; `PORT` still overrides it for `dev:api`.)

E2E is intentionally **not** part of `npm test` (unit + db + api only): it
needs browsers and the full stack, and runs via `test:e2e`.

## Fixtures, runIds and parallel safety

`e2e/fixtures.ts` provides:

- **`runId`** — unique per test (`e2e-<workerIndex>-<uuid>`), passed to the
  UI as `?run=<runId>` and sent as `X-Test-Run-Id` on every API request.
  After the test (pass or fail) it cleans up **only that run's rows** via
  the existing privileged cleanup helper (`tests/db/helpers.ts`).
- **`db`** — a `pg` pool from the shared pool factory for direct SQL
  assertions (conservation, parity with `calc_commission_cents`, counts).
- **`data`** — a seeded data factory (fixed seed 42, mulberry32):
  deterministic `@example.com` emails, titles and amounts. Same seed →
  same data, on every machine.

**Why seeded data doesn't collide between parallel tests:** isolation does
not come from data uniqueness. Two parallel tests may well generate the
same email or amount from the same seed — and it doesn't matter, because
every row is scoped by the per-test `test_run_id`: queries, uniqueness
(`UNIQUE (test_run_id, idempotency_key)`) and cleanup are all namespaced by
run. Deterministic data exists for reproducibility (a failure replays the
exact same inputs), while `test_run_id` provides the isolation.

`fullyParallel: true` with a bounded worker count (4 local / 2 CI) keeps
real browsers from starving each other on small machines.

## No `waitForTimeout`, ever

Fixed sleeps make suites slow _and_ flaky: they guess durations instead of
observing state. E2E tests here therefore use only:

- **Web-first assertions** — `expect(locator).toBeVisible()`,
  `toContainText`, `toHaveCount`, … (Playwright auto-retries until the
  expectation holds or times out);
- `page.waitForResponse(...)` for capturing the raw payment API response
  (a network event, not a timer) — used for the three-way
  **API JSON = UI integer cents = DB values** assertions;
- `expect.poll(...)` would be the allowed tool for DB reads that can lag
  (currently direct `db` queries after UI success are already consistent,
  so it isn't needed).

An ESLint `no-restricted-syntax` rule over `e2e/**` fails `npm run lint`
if `waitForTimeout`, `waitForSelector`, `test.only` or `test.skip` appear.

## Decisive tests vs smoke tests

Double-submit protection has two **decisive** E2E tests in
`e2e/idempotency.spec.ts`, and they are the proof for it:

1. **The key-equality dblclick test** — captures every outgoing
   `POST /payments` request and asserts all of them carry the _same_
   non-empty `Idempotency-Key` (`new Set(keys).size === 1`), every response
   is 200/201, and the DB ends with exactly 1 settlement + 1 invoice. This
   is the test that goes red under mutation #26 (new key per click:
   `Set` size 2) _by itself_, with no help from the sequential test.
2. **The sequential re-submit test** — submits the same attempt twice in a
   row and asserts the UI ends on the same replayed result with no error.
   Decisive for key _stability across retries_ (a new key per submit would
   surface `ALREADY_SETTLED` here).

**Smoke tests** (fast regression guards, not the proof for races or
idempotency): `missing-run.spec.ts` (error state + zero API requests),
`isolation.spec.ts` (cross-run `NOT_FOUND` shape), and the retained
non-deterministic `Promise.all` bid-vs-close race in the API concurrency
suite — useful as a broad consistency check, while the _deterministic_
locked-order variants are the decisive race tests there.

## Page object

`e2e/pages/AuctionPage.ts` wraps the one-page UI so tests read like
stories (`createAuction → placeBid → close → payAndCapture`). Every action
ends in a web-first assertion on visible state.

## Debugging a failure

- `test-results/<test>-<project>/error-context.md` — page snapshot + source
  at the failure point (written automatically).
- Traces: `trace: 'on-first-retry'` — re-run locally (CI retries once),
  then inspect with `npx playwright show-trace test-results/<...>/trace.zip`
  for the timeline, network, console and DOM snapshots step by step.
- HTML report: `playwright-report/` (`npx playwright show-report`).
- If the API can't reach PostgreSQL you'll see the `FATAL: PostgreSQL
unreachable …` message above instead of a timeout — start the stack with
  `npm run db:up && npm run db:migrate`.
