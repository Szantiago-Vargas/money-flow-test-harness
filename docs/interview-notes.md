# Interview notes

Key design decisions, why they were made, and what would change in a
production-shaped system. (No personal data; this is about the code.)

## Integers and basis points, never floats

- **Decision:** money is integer cents; fees are integer basis points
  (`fee_bps` 0–10000); commission is
  `floor((gross * fee_bps + 5_000) / 10_000)` in one pure module.
- **Why:** floats cannot represent most decimal fractions, so money math
  in floats drifts by cents. Integer arithmetic with an explicit
  round-half-up rule is exact, portable, and auditable — including a
  safe-integer ceiling (`MAX_GROSS_CENTS`) so products can never overflow
  JS numbers. SQL mirrors the formula as a function and a parity test
  proves they agree over 1,200+ seeded cases.
- **In production:** the same, plus a decimal type at external boundaries
  (payment gateways return strings) converted to cents exactly once, at
  the edge — never inside business logic.

## DB guards vs API checks (defense in depth)

- **Decision:** the API validates first with clean business errors, and
  PostgreSQL independently enforces shape (CHECKs), uniqueness, state
  transitions and immutability (triggers). A test bypasses the API with
  raw SQL to prove the DB still rejects.
- **Why:** any single layer can be bypassed by a future code path, a
  script, or a bug. Two layers with the _same_ invariants turn silent
  corruption into loud rejections.
- **In production:** same idea, plus least-privilege roles so the app
  service cannot even attempt forbidden writes, and constraints reviewed
  as part of schema migrations with the same rigor as code.

## Idempotency under concurrency

- **Decision:** claim the key inside the payment transaction with
  `INSERT … ON CONFLICT DO NOTHING`, then re-read with a separate SELECT
  at READ COMMITTED. The payload hash (including the auction id) decides
  replay vs conflict; failures roll the claim back so keys are never
  burned by validation errors.
- **Why:** the UNIQUE index is the only race-proof arbiter — an `if`
  check in code is not. READ COMMITTED's per-statement snapshots are
  exactly what makes the claim-block-then-re-read sequence work;
  REPEATABLE READ would freeze the snapshot before the winner commits
  and break replays.
- **In production:** identical pattern, plus storing the full response
  (or its resource ids, as here) and alerting on conflict spikes.

## The privileged escape hatch is a convention, not a control

- **Decision:** triggers can be bypassed when
  `app.allow_privileged_write = 'on'` is set with `SET LOCAL` — used only
  by test cleanup/injection helpers, documented as test-only.
- **Why:** settled/append-only guards would otherwise make test cleanup
  impossible; a scoped, transactional, explicit switch keeps the default
  blocked while letting tests clean up exactly their own rows.
- **In production:** this would **not** exist as a GUC. The equivalent
  protection is roles and `REVOKE`: the app role simply lacks
  UPDATE/DELETE/TRUNCATE privileges on those tables, and a separate
  break-glass role is audited. A convention anyone can set is not a
  security boundary.

## Reconciliation catches consistent-but-wrong data

- **Decision:** tamper tests move 1 cent between commission and seller
  (sum unchanged, so every CHECK passes) and expect the reconciler —
  which _recomputes_ commission from gross + the fee snapshot — to catch
  it. Trusting stored values would miss exactly this class.
- **Why:** CHECKs prove internal consistency, not correctness. A row can
  add up perfectly and still be wrong. Recomputation from independent
  inputs (gross, fee snapshot, winning bid) is the only check that
  catches a consistent-but-wrong split.
- **In production:** reconciliation runs on a schedule against the
  ledger of record, alerts on any discrepancy, and never auto-fixes —
  humans decide. Root-cause suppression (one discrepancy per root cause)
  keeps reports actionable; the trade-off is that a second tamper behind
  the first surfaces on the next run.

## test_run_id is the isolation model

- **Decision:** every row and query is scoped by `test_run_id`
  (`X-Test-Run-Id` header in the API, `?run=` in the UI, the run id in
  reconciliation events), and idempotency keys are namespaced by it:
  `UNIQUE (test_run_id, idempotency_key)`.
- **Why:** parallel tests then cannot collide or poison each other —
  isolation comes from namespacing, not from making test data unique.
  Seeded generators stay deterministic (same inputs every run) while
  run ids keep runs apart.
- **In production:** the analogue is tenant scoping on every query,
  with row-level security as the backstop instead of relying on every
  `WHERE` clause being remembered.

## Deterministic concurrency tests (no sleeps)

- **Decision:** concurrency tests either hold a lock externally and
  observe the waiting backend in `pg_stat_activity` by pid, or assert
  only final DB state after `Promise.all`. Polling is condition-based
  with a hard deadline used only as a failure bound.
- **Why:** sleeps guess durations and flake under load; observable DB
  state (lock waits, committed rows) is deterministic — the test cannot
  pass early or late, it can only pass correctly or time out loudly.
- **In production:** the same principle for load/chaos tests — assert
  invariants on final state, never on timing.

## Mutation testing proves the tests can fail

- **Decision:** every meaningful guard has a recorded deliberate bug
  (38 so far: rounding flips, dropped checks/triggers/locks, header
  removals, trust-the-stored-value) with the exact test that went red,
  performed and reverted for real.
- **Why:** a green suite only proves the tests _pass_; mutations prove
  they can _fail_. Several mutations exposed real gaps (a flaky
  lock test, a TRUNCATE test that stalled the parallel suite, a status
  test that never actually reached its CHECK) — each gap was fixed and
  re-run, which is exactly the value.
- **In production:** mutation testing runs in nightly CI on the money
  paths specifically, with a kill-rate budget, not on the whole suite.
