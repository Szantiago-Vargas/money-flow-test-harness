# Money contract

The invariants below are the product being verified by this harness. They are
enforced in TypeScript (`src/money/money.ts`), in PostgreSQL constraints, and
in SQL (`calc_commission_cents`), and the test suite proves the three agree.

## Amounts and fees

- Single currency: USD. All money is **integer cents** in columns/fields named
  `*_cents`. Never floats, never decimal strings in business logic.
- Fees are integer **basis points**: `fee_bps` in `[0, 10000]` (100 bps = 1%).
  Never float percentages.
- Bids and starting prices must be `> 0` (zero is meaningless there); other
  money columns allow `>= 0`.

## Rounding rule (fixed)

```
commission_cents = round_half_up(gross_cents * fee_bps / 10_000)
                 = floor((gross_cents * fee_bps + 5_000) / 10_000)
```

Implemented with integer arithmetic only (add half the divisor, then floor).
An exact `.5` rounds **up**: `gross=50, fee_bps=100` → 0.5 → `1` cent.

The identical formula exists as the SQL function
`calc_commission_cents(gross bigint, fee_bps int)`. The DB does **not** put the
formula inside a CHECK; a parity test compares SQL vs TypeScript over the
boundary cases plus 1,200+ seeded cases. Recomputation in the future batch
reconciliation handler uses the same function/module.

## Safe-integer guard

`MAX_GROSS_CENTS = 100_000_000_000` ($1,000,000,000.00) in
`src/money/money.ts`. With the maximum fee:

```
100_000_000_000 * 10_000 + 5_000 = 1_000_000_000_005_000
                                 < Number.MAX_SAFE_INTEGER (9_007_199_254_740_991)
```

- TypeScript throws a typed `AmountTooLargeError` above the max, and
  `InvalidAmountError` / `InvalidFeeBpsError` for negatives, floats, NaN,
  or `fee_bps` outside `[0, 10000]`.
- PostgreSQL mirrors the ceiling with `CHECK (… <= 100000000000)` on every
  money column, so the database can never hold a value the module rejects.
- The `pg` driver returns BIGINT as a string; `src/db/pool.ts` registers a
  type parser (OID 20) that converts to Number and **throws** if the value
  is not a safe integer, instead of silently rounding money.

## Conservation and invoice

- Settlement: `gross_cents = commission_cents + seller_settlement_cents`
  (TypeScript invariant **and** DB CHECK).
- Invoice: `invoice_total_cents = gross_cents` and
  `gross_cents = commission_cents + seller_net_cents` (both DB CHECKs).
- One auction has at most one settlement and at most one invoice
  (`UNIQUE` on `auction_id`).
- Settlements store a `fee_bps` snapshot taken at settlement time, so
  reconciliation can recompute commission from the settlement row alone.

## State machine and winner integrity

`open -> closed -> settled`, enforced by the server/DB, no shortcuts:

- A `closed`/`settled` auction must have `winning_bid_id` and `gross_cents`
  (`CHECK (status = 'open' OR (winning_bid_id IS NOT NULL AND gross_cents IS NOT NULL))`).
- Reverse direction (migration `002`): an `open` auction must carry **neither**
  (`CHECK (status <> 'open' OR (winning_bid_id IS NULL AND gross_cents IS NULL))`).
  The winner/gross pair may only appear together with the move to `closed`.
- The winning bid must belong to the same auction: composite FK
  `(winning_bid_id, id) -> bids (id, auction_id)`, `DEFERRABLE INITIALLY
DEFERRED` to break the circular FK cleanly. `fee_bps` is fixed at creation.
- No bids unless the auction is `open` (bid INSERT trigger). The trigger
  locks the auction row `FOR SHARE` before reading its status, so a bid
  racing a close either lands before it or blocks until the close commits
  and is then rejected — proven by a two-connection concurrency test.
- `settled` is terminal: a trigger blocks UPDATE/DELETE of a settled auction
  (the `closed -> settled` transition itself is allowed). Settlements and
  invoices are append-only (same trigger pattern), and `TRUNCATE` on
  `auctions`/`settlements`/`invoices` is blocked at statement level.
- DB-level state machine (migration `003`, BEFORE UPDATE trigger): allowed
  transitions are `open -> closed`, `closed -> settled`, or no status change;
  everything else is rejected. `id`, `test_run_id`, `seller_email`,
  `starting_price_cents` and `fee_bps` are immutable after creation, and
  `winning_bid_id`/`gross_cents` freeze once the auction leaves `open`.
  `closed -> settled` additionally requires the settlement **and** invoice
  rows to already exist, and those rows may only be inserted while the
  auction is `closed`.

### Deliberately NOT enforced in the DB: cross-table amount equality

The DB does **not** check that `auctions.gross_cents` equals the winning
bid's amount, nor that settlement/invoice amounts match the auction. Those
comparisons are intentionally left to the batch reconciliation handler
(Phase 4), so it has real discrepancies to detect and report. The DB enforces
shape and conservation within each row; reconciliation enforces agreement
**across** rows.

## Privileged-write escape hatch (TEST-ONLY)

The guards above would also block test cleanup. Inside a transaction only:

```sql
SELECT set_config('app.allow_privileged_write', 'on', true); -- SET LOCAL equivalent
```

bypasses the settled/append-only/state-machine/truncate triggers. **Default
behaviour with the setting unset is BLOCKED.** Production code must never set
this; the test cleanup helper (`tests/db/helpers.ts`) is the only intended
user, and it sets it with `SET LOCAL` semantics inside a transaction that
deletes only rows of its own `test_run_id`.

Honest scope: this escape hatch is a **test-only convention, not a security
control**. Any session that can set it in this local setup can bypass the
guards — nothing technical stops the application role from doing so. In a
production-shaped system the same protection would be enforced with database
roles and `REVOKE` (e.g. a role that simply has no UPDATE/DELETE/TRUNCATE
privileges on these tables), not with a GUC convention.

## Idempotency and test_run_id namespaces

`idempotency_keys` has `UNIQUE (test_run_id, idempotency_key)`.

**`test_run_id` acts as the tenant/namespace for idempotency keys.** The same
key in two different runs is two different keys — that is what makes parallel
test runs safe without collisions. Within one run, the same key + same payload
succeeds without a second settlement/invoice, and the same key + different
amount must be rejected with HTTP 409 by the API (later phase); the UNIQUE
constraint is the database backstop that makes concurrent identical requests
safe. Every business table carries `test_run_id NOT NULL`, indexed.

## Data boundary

Synthetic data only: `@example.com` emails (enforced by an anchored,
case-insensitive DB CHECK, `^[^@[:space:]]+@example\.com$`),
deterministic seeded generators with fixed seeds, zero PII.
