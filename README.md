# Money-flow test harness

[![CI](https://github.com/Szantiago-Vargas/money-flow-test-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/Szantiago-Vargas/money-flow-test-harness/actions/workflows/ci.yml)

A portfolio project for an SDET application: **automated verification of money
flows**, not product features. A synthetic auction (publish → bids → close →
pay) is driven end-to-end through a real browser, an API, and batch
reconciliation — and commission, settlement and invoice are proven to
reconcile **to the cent**, including by querying PostgreSQL directly with
SQL. The UI is deliberately minimal; the tests are the product.

## What to look at in 3 minutes

1. **The browser flow:** [`e2e/full-flow.spec.ts`](e2e/full-flow.spec.ts) —
   Playwright drives create → 3 bids → close → pay, then asserts in SQL
   (conservation, invoice total, BigInt oracle + SQL function parity,
   UI = API = DB).
2. **The money rules:** [`src/money/money.ts`](src/money/money.ts) (the one
   pure module everything imports) and [`docs/money-contract.md`](docs/money-contract.md).
3. **The invariants in the database:** [`migrations/`](migrations/) —
   CHECKs, UNIQUEs, composite FKs and triggers that reject bad money even
   if every API check is bypassed.
4. **Reconciliation with injected discrepancies:** [`src/recon/handler.ts`](src/recon/handler.ts)
   and [`tests/recon/handler.test.ts`](tests/recon/handler.test.ts) —
   1-cent tampers that pass the CHECKs are caught by recomputation, with
   exact expected-vs-actual reporting.
5. **Proof the tests can fail:** [`docs/mutation-checks.md`](docs/mutation-checks.md)
   — 38 deliberate bugs actually injected, each recorded with the test that
   went red.

## By the numbers

Counts from running the suites in this repo (not estimates):

| Layer                                                   | Tests                              |
| ------------------------------------------------------- | ---------------------------------- |
| Unit (money module)                                     | 32                                 |
| DB (constraints, triggers, SQL parity)                  | 73                                 |
| API (`fastify.inject()` vs Postgres, incl. concurrency) | 40                                 |
| Reconciliation (handler, storage, CLI)                  | 41                                 |
| **Total `npm test`**                                    | **186** (18 files)                 |
| Playwright E2E                                          | 14 cases × chromium + firefox      |
| Deliberate mutations run                                | 38 (see `docs/mutation-checks.md`) |
| SQL migrations                                          | 4                                  |

## Architecture

```mermaid
flowchart TB
  subgraph App["App path"]
    UI["Browser UI<br/>(React, ui/)"] --> API["Fastify API<br/>(src/api)"]
    API --> PG[("PostgreSQL 16")]
  end
  subgraph Recon["Reconciliation path — local adapters, not AWS infrastructure"]
    Batch["Batch files NDJSON<br/>(StorageAdapter, S3-like)"] --> Handler["Recon handler<br/>(Lambda-like, READ ONLY tx)"]
    Handler --> PG2[("PostgreSQL")]
    Handler --> Logs["Structured JSON logs<br/>(CloudWatch-style)"]
  end
```

The auction state machine (guards enforced in the API **and** in DB triggers):

```mermaid
stateDiagram-v2
  [*] --> open
  open --> closed: close requires a winning bid
  closed --> settled: settlement + invoice rows must exist first
  settled --> [*]
```

## The money contract

Full text: [`docs/money-contract.md`](docs/money-contract.md).

- All money is **integer cents** (`*_cents`); never floats.
- Fees are integer **basis points** `fee_bps` ∈ [0, 10000].
- Commission: `floor((gross_cents * fee_bps + 5_000) / 10_000)` — round-half-up, integer arithmetic only.
- Conservation: `gross = commission + seller_settlement` (code **and** DB CHECK).
- Invoice: `invoice_total = gross`, split as `commission + seller_net`.
- Idempotency: same key + same payload replays; same key + different amount → 409, backstopped by a UNIQUE constraint.

## How verification works

Three independent layers must all agree:

1. **Code** — the pure money module (`src/money/`) with boundary + property
   tests (BigInt oracle independent of the implementation).
2. **Database** — CHECK/UNIQUE/FK/trigger constraints prove bad data is
   rejected even if the API is bypassed; tests then re-read the rows with
   plain SQL and recompute.
3. **UI/E2E + SQL** — Playwright drives a real browser, captures the raw
   API JSON, and asserts **API = UI-displayed integer cents = DB**.

And the tests themselves are verified by **mutation testing**: deliberately
breaking the code and confirming a specific test goes red. Three examples
from [`docs/mutation-checks.md`](docs/mutation-checks.md):

- **#16** — skip the payment payload-hash comparison → the
  different-amount idempotency test goes red (409 expected, replay served).
- **#17** — remove the payment path's `FOR UPDATE` row lock → the
  deterministic lock-wait concurrency test goes red (it observes the
  waiting backend in `pg_stat_activity` by pid, so timing cannot hide it).
- **#24** — make the UI display a floor-computed commission → the rounding
  E2E goes red on the UI-vs-API/DB comparison (.5 and .991 cases).

## Quick start

Requires Node.js 22 and Docker.

```bash
cp .env.example .env
npm ci
npm run db:up        # PostgreSQL 16 on localhost:5433
npm run db:migrate   # applies migrations/*.sql (idempotent, checksum-tracked)
npm run test:unit    # money-module unit tests (no database needed)
npm run test:db      # DB constraint / trigger / SQL-parity tests
npm run test:api     # API tests via fastify.inject() against Postgres
npm run test:recon   # reconciliation handler / storage / CLI tests
npm test             # all Vitest projects (unit + db + api + recon)
npm run lint
npm run typecheck
```

To stop the database: `npm run db:down`. To reset it completely:
`docker compose down -v && npm run db:up && npm run db:migrate`.

### API

```bash
npm run dev:api      # Fastify on http://localhost:3100 (PORT env to override)
```

Every request needs `X-Test-Run-Id: <your-run-id>`; payments also need
`Idempotency-Key`. Minimal flow:

```bash
RUN=demo-run-1
curl -s -X POST localhost:3100/auctions -H "X-Test-Run-Id: $RUN" -H 'content-type: application/json' \
  -d '{"seller_email":"seller@example.com","title":"Synthetic sale","starting_price_cents":10000,"fee_bps":1000}'
curl -s -X POST localhost:3100/auctions/<id>/bids -H "X-Test-Run-Id: $RUN" -H 'content-type: application/json' \
  -d '{"bidder_email":"bidder@example.com","amount_cents":15000}'
curl -s -X POST localhost:3100/auctions/<id>/close -H "X-Test-Run-Id: $RUN"
curl -s -X POST localhost:3100/auctions/<id>/payments -H "X-Test-Run-Id: $RUN" -H 'Idempotency-Key: pay-1' \
  -H 'content-type: application/json' -d '{"amount_cents":15000}'
```

Full contract (status/error codes, payment check order, idempotency
semantics, log shape): [`docs/api-contract.md`](docs/api-contract.md).

### E2E

```bash
npm run e2e:install   # download Chromium + Firefox (once)
npm run test:e2e      # real browsers drive the UI; money asserted in SQL
```

Playwright starts the API (port 3100) and the UI (port 5173) itself; see
[`docs/e2e-guide.md`](docs/e2e-guide.md) for runId fixtures, the
no-`waitForTimeout` rule, and how to debug a failure with traces.

### Reconciliation

Local AWS-style boundary, no AWS account or SDK: a filesystem
“S3-like” batch adapter → a Lambda-shaped handler → PostgreSQL (read-only),
emitting a deterministic discrepancy report.

```bash
npm run recon -- --run <test_run_id> --key <batch_key>   # exit 0 clean / 1 discrepancies / 2 execution error
npm run test:recon
```

The batch file (NDJSON) must exist under
`<RECON_BATCH_DIR|./.local-batches>/recon-batches/<batch_key>` — tests
generate it from settled DB rows with `buildBatchText`. Report JSON goes
to stdout, structured logs to stderr. See
[`docs/reconciliation.md`](docs/reconciliation.md).

### Run exactly what CI runs

```bash
# job: test
npm ci
npm run lint
npm run typecheck
npm run db:migrate
npm run test:unit
npm run test:db
npm run test:api
npm run test:recon
node scripts/check-story-matrix.mjs

# job: e2e (per browser leg)
npm run db:migrate
npx playwright install --with-deps chromium   # or: firefox
npm run test:e2e:chromium                      # or: npm run test:e2e:firefox
```

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on pushes to `main` and on
pull requests; superseded runs are cancelled. Two jobs:

- **`test`** — lint, typecheck, migrate, unit + db + api + recon tests and
  the story-matrix check, against a PostgreSQL 16 service container
  (health-checked, so steps fail fast if the DB is not ready).
- **`e2e`** (`needs: test`, matrix over chromium/firefox, one leg each) —
  installs only that leg's browser (`playwright install --with-deps`) and
  runs the Playwright suite. Reports and traces are uploaded **always** as
  artifacts named `playwright-report-<browser>` (7-day retention): find
  them under **Actions → the run → Artifacts**.

## Honest limits

- Local adapters, **not production AWS infrastructure** — the
  S3/Lambda/CloudWatch shapes are mirrored locally; no AWS account or SDK.
- Single currency USD, amounts in integer cents; synthetic data only
  (`@example.com`, seeded generators, zero PII), non-production only.
- The Pay button intentionally has **no in-flight guard**: a double-submit
  reaches the API so the server-side idempotency key is what is actually
  exercised (a real product would have both layers).
- API port is **3100** because 3000 collided with another local project
  during development.
- `INVOICE_TOTAL_MISMATCH` is provoked via a stub pool in tests because
  the real CHECK makes such a row impossible in Postgres.
- Root-cause suppression in reconciliation is a deliberate trade-off: one
  root cause produces one discrepancy, and a second tamper hidden behind
  it surfaces only on re-run after the first is fixed.
- Selenium/Cypress/Puppeteer are intentionally **not** in this repo;
  Playwright is the only browser tool.

## Layout

```
src/money/       pure money module (no I/O): commission, settlement, invoice
src/api/         Fastify API (state machine + idempotent payments, plain SQL)
src/recon/       batch reconciliation handler (local S3-like adapter, read-only)
ui/              minimal React+Vite UI (display only — never computes money)
e2e/             Playwright (chromium + firefox) with direct SQL assertions
src/db/pool.ts   pg pool + BIGINT→Number safe-integer parser (OID 20)
migrations/      numbered SQL migrations, one transaction each
scripts/         migration runner (checksum per file) + story-matrix check
tests/unit/      Vitest project "unit" — never needs Postgres
tests/db/        Vitest project "db" — parallel-safe, own test_run_id each
tests/api/       Vitest project "api" — fastify.inject() against Postgres
tests/recon/     Vitest project "recon" — handler, storage adapter, CLI exits
docs/            money contract, API contract, E2E guide, reconciliation,
                 mutation checks, story matrix, interview notes
```

## Troubleshooting

- On WSL with both Docker Desktop and a native WSL Docker daemon, `localhost:5433` may reach a stale PostgreSQL instance from the other engine — if migrations/tests behave as if your database never resets, pick another host port locally (`POSTGRES_PORT` + `DATABASE_URL` in `.env`).
