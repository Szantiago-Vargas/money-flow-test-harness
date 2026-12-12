# AGENTS.md — guardrails for this repository

## Project goal

A portfolio-grade **money-flow test harness** for an SDET role. The product
being showcased is automated verification (UI + business rules + PostgreSQL),
not visual design or feature breadth. An interviewer should see within
3 minutes: (1) a full auction flow in the browser, (2) a local batch
reconciliation step with an AWS-style boundary (no AWS account needed),
(3) Playwright tests (Chromium + Firefox) that drive the UI and then query
PostgreSQL to prove commission/settlement/invoice reconcile to the cent,
(4) parallel-safe tests via per-run `test_run_id`, (5) GitHub Actions CI.

Phases 1–3 are built (money module + schema, Fastify API, minimal UI +
Playwright E2E with SQL assertions). Reconciliation (Phase 4) and CI come
next, only when asked. Do not start later phases without being asked.

## Stack (decided — do not change without asking)

Node.js 22 LTS + TypeScript (strict), single npm package · PostgreSQL 16
(docker-compose locally, service container in CI) · Fastify + `pg` driver,
**no ORM**, plain numbered SQL migrations with a tiny custom runner ·
Vitest (three projects: `unit`, `db`, `api`) · Playwright (Chromium +
Firefox) · minimal React + Vite UI (`ui/`, Vite `/api` proxy to the API) ·
ESLint + Prettier.
Single currency USD; amounts are integer minor units (cents).

## OUT OF SCOPE (never build or add dependencies for these)

Authentication/OAuth/roles · real payment gateways (Stripe/PSE) or external
webhooks · Terraform/IAM/real AWS deployment · Selenium/Cypress/Puppeteer ·
charts/animations/dark mode/styling polish · real or sanitized third-party
data. If something out of scope seems needed, ask first.

## Money contract (invariants — full text in docs/money-contract.md)

- Integer cents in `*_cents` columns/fields. Never float money.
- `fee_bps` integer in `[0, 10000]`. Never float percentages.
- `commission_cents = floor((gross_cents * fee_bps + 5_000) / 10_000)`
  (round-half-up, integer arithmetic only) in TS **and** the SQL function
  `calc_commission_cents`; parity is proven by test. No formula in CHECKs.
- `MAX_GROSS_CENTS = 100_000_000_000`, mirrored by DB CHECKs. Typed errors
  for negatives, floats, NaN, out-of-range fees, amounts above the max.
  The `pg` BIGINT parser (OID 20) converts to Number and throws on unsafe
  integers.
- Conservation: `gross = commission + seller settlement`; invoice total
  equals gross with the same breakdown (code **and** DB CHECKs).
- State machine `open -> closed -> settled`; no bids unless open; cannot
  close without a winning bid; settled is terminal (DB trigger); settlements
  and invoices are append-only. The `app.allow_privileged_write` escape hatch
  is test-only (SET LOCAL in a transaction) and documented as such.
- Idempotency: `UNIQUE (test_run_id, idempotency_key)` — `test_run_id` is
  the tenant/namespace for keys. Same key + same payload → success, no
  duplicate; same key + different amount → HTTP 409 (later API phase).

## Data boundary

Synthetic only: `@example.com` emails, seeded deterministic generators
(fixed seed), zero PII. Every business row carries `test_run_id`.

## Working rules

- Small, reviewable, conventional-commit messages; one logical change each.
- Money logic lives in ONE pure module (`src/money/`, no I/O). API/batch
  import it; SQL uses the identical function or stored values. No divergent
  copies.
- Tests first for the money module; boundary-value tests are mandatory.
- No `waitForTimeout` in Playwright, ever (ESLint-enforced in `e2e/`).
  Web-first asserts only; `expect.poll` solely for lagging DB reads.
- UI rules: the browser **never computes money** — no commission/settlement
  math in `ui/`; it only displays integer cents returned by the API (an
  optional separate element may format `$` for humans, tests assert the
  integer-cents elements). The run id comes from `?run=<test_run_id>` and
  is sent as `X-Test-Run-Id` on **every** API request; missing run id shows
  an error state and sends nothing. Every interactive element carries a
  stable `data-testid`; API errors are shown via their stable `code`
  (`data-testid="error-code"`). No router/CSS framework/UI kit.
- Migrations: each file in its own transaction, checksum in a tracking
  table, fail loudly if an applied file changed, re-runs are idempotent.
- Don't invent features; if ambiguous, ask one concise question + propose
  a default.
- English for all code, comments, commits, docs, and test names.
