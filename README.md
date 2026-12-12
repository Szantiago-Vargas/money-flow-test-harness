# Money-flow test harness

[![CI](https://github.com/OWNER/REPO/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/REPO/actions/workflows/ci.yml)

> Badge slug is a placeholder (`OWNER/REPO`): replace it with the real
> GitHub slug after the first push and verify the badge renders then.

Portfolio project for an SDET application: automated verification of money
behavior (UI + business rules + PostgreSQL) for a synthetic auction flow —
seller publishes a sale, bidders bid, the sale closes, payment posts, and
commission / settlement / invoice must reconcile **to the cent**, including
when checked directly in PostgreSQL with SQL.

**Phases 1–4 (this state):** the foundation — a pure TypeScript money module
(integer cents, basis-point fees, documented round-half-up), a PostgreSQL
schema whose constraints encode the same invariants, a checksum-tracking
migration runner, unit + DB tests, and a Fastify API that enforces the state
machine and idempotency in short locked transactions. See
[`docs/money-contract.md`](docs/money-contract.md),
[`docs/api-contract.md`](docs/api-contract.md) and [`AGENTS.md`](AGENTS.md).

> Honesty note: the ingestion/reconciliation model mirrors
> **S3 → Lambda → PostgreSQL**, but this repo runs on local adapters, not on
> production AWS infrastructure. No AWS account is needed; everything runs
> locally with synthetic data only.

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
npm test             # all projects (unit + db + api)
npm run lint
npm run typecheck
```

To stop the database: `npm run db:down`. To reset it completely:
`docker compose down -v && npm run db:up && npm run db:migrate`.

## API (Phase 2)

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

## E2E (Phase 3)

```bash
npm run e2e:install   # download Chromium + Firefox (once)
npm run test:e2e      # real browsers drive the UI; money asserted in SQL
```

Playwright starts the API (port 3100) and the UI (port 5173) itself; see
[`docs/e2e-guide.md`](docs/e2e-guide.md) for runId fixtures, the
no-`waitForTimeout` rule, and how to debug a failure with traces.

## Reconciliation (Phase 4)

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

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on pushes to `main` and on
pull requests; superseded runs are cancelled. Two jobs:

- **`test`** — lint, typecheck, migrate, then unit + db + api + recon tests
  against a PostgreSQL 16 service container (health-checked, so steps fail
  fast if the DB is not ready).
- **`e2e`** (`needs: test`, matrix over chromium/firefox, one leg each) —
  installs only that leg's browser (`playwright install --with-deps`) and
  runs the Playwright suite. Reports and traces are uploaded **always** as
  artifacts named `playwright-report-<browser>` (7-day retention): find
  them under **Actions → the run → Artifacts**.

Run exactly what CI runs, locally (with the local stack from Quick start —
in CI, `DATABASE_URL` comes from the workflow env pointing at the service
container, no `.env` or docker compose needed there):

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

# job: e2e (per browser leg)
npm run db:migrate
npx playwright install --with-deps chromium   # or: firefox
npm run test:e2e:chromium                      # or: npm run test:e2e:firefox
```

## Layout

```
src/money/       pure money module (no I/O): commission, settlement, invoice
src/api/         Fastify API (state machine + idempotent payments, plain SQL)
src/recon/       batch reconciliation handler (local S3-like adapter, read-only)
ui/              minimal React+Vite UI (display only — never computes money)
e2e/             Playwright (chromium + firefox) with direct SQL assertions
src/db/pool.ts   pg pool + BIGINT→Number safe-integer parser (OID 20)
migrations/      numbered SQL migrations, one transaction each
scripts/         tiny migration runner (checksum per file, fail on drift)
tests/unit/      Vitest project "unit" — never needs Postgres
tests/db/        Vitest project "db" — parallel-safe, own test_run_id each
tests/api/       Vitest project "api" — fastify.inject() against Postgres
tests/recon/     Vitest project "recon" — handler, storage adapter, CLI exits
docs/            money contract, mutation checks, story matrix
```

## Troubleshooting

- On WSL with both Docker Desktop and a native WSL Docker daemon, `localhost:5433` may reach a stale PostgreSQL instance from the other engine — if migrations/tests behave as if your database never resets, pick another host port locally (`POSTGRES_PORT` + `DATABASE_URL` in `.env`).
