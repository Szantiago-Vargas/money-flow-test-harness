# Money-flow test harness

Portfolio project for an SDET application: automated verification of money
behavior (UI + business rules + PostgreSQL) for a synthetic auction flow —
seller publishes a sale, bidders bid, the sale closes, payment posts, and
commission / settlement / invoice must reconcile **to the cent**, including
when checked directly in PostgreSQL with SQL.

**Phase 1 (this state):** the foundation — a pure TypeScript money module
(integer cents, basis-point fees, documented round-half-up), a PostgreSQL
schema whose constraints encode the same invariants, a checksum-tracking
migration runner, and unit + DB tests that prove the constraints reject bad
data. See [`docs/money-contract.md`](docs/money-contract.md) and
[`AGENTS.md`](AGENTS.md).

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
npm test             # both projects
npm run lint
npm run typecheck
```

To stop the database: `npm run db:down`. To reset it completely:
`docker compose down -v && npm run db:up && npm run db:migrate`.

## Layout

```
src/money/       pure money module (no I/O): commission, settlement, invoice
src/db/pool.ts   pg pool + BIGINT→Number safe-integer parser (OID 20)
migrations/      numbered SQL migrations, one transaction each
scripts/         tiny migration runner (checksum per file, fail on drift)
tests/unit/      Vitest project "unit" — never needs Postgres
tests/db/        Vitest project "db" — parallel-safe, own test_run_id each
docs/            money contract, mutation checks, story matrix
```

## Troubleshooting

- On WSL with both Docker Desktop and a native WSL Docker daemon, `localhost:5433` may reach a stale PostgreSQL instance from the other engine — if migrations/tests behave as if your database never resets, pick another host port locally (`POSTGRES_PORT` + `DATABASE_URL` in `.env`).
