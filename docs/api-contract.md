# API contract

Fastify, no ORM, plain SQL through `pg`. Money is computed **only** through
`src/money/` (plus the SQL parity function used by tests/reconciliation).
Tests drive this API with `fastify.inject()` — no network port needed.

## Headers

| Header            | Required                      | Missing/invalid               |
| ----------------- | ----------------------------- | ----------------------------- |
| `X-Test-Run-Id`   | every request                 | `400 MISSING_TEST_RUN_ID`     |
| `Idempotency-Key` | `POST /auctions/:id/payments` | `400 MISSING_IDEMPOTENCY_KEY` |

Every query is scoped by `test_run_id`: a run can never read or modify
another run's rows. Cross-run or unknown ids return `404 NOT_FOUND`
(never 403 — existence is not leaked across runs).

## Endpoints

| Method & path                 | Body                                                   | Success                                                       | Notes                                                                                                                       |
| ----------------------------- | ------------------------------------------------------ | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `POST /auctions`              | `{seller_email, title, starting_price_cents, fee_bps}` | `201` auction                                                 | validates via the money module (fee range, safe-integer ceiling); `starting_price_cents = 0` → `422 INVALID_STARTING_PRICE` |
| `POST /auctions/:id/bids`     | `{bidder_email, amount_cents}`                         | `201` bid                                                     | locks the auction row `FOR UPDATE` in the tx, then checks status and the current highest bid inside the same tx             |
| `POST /auctions/:id/close`    | —                                                      | `200` auction                                                 | locks the row, picks the highest bid in the same tx, sets `closed + winning_bid_id + gross_cents`                           |
| `POST /auctions/:id/payments` | `{amount_cents}` + `Idempotency-Key`                   | `201` new / `200` replay (`Idempotent-Replay: true`)          | see _Payment check order_ below; body `{auction_id, status, settlement, invoice}`; `invoice_number = INV-<auction uuid>`    |
| `GET /auctions/:id`           | —                                                      | `200` auction + `bids[]` + `settlement`/`invoice` (or `null`) | scoped to the caller's run                                                                                                  |

Bid rules: the auction must be `open` (`409 AUCTION_NOT_OPEN`), the amount
must be `>= starting_price_cents` (`422 BID_BELOW_STARTING_PRICE`) and
**strictly greater** than the current highest bid (`422 BID_NOT_HIGHER`).
Because the auction row is locked `FOR UPDATE` before the highest bid is
read, two simultaneous bids cannot both pass at the same amount.

Schema ceilings: `starting_price_cents`/`amount_cents` (bids and payments)
are bounded by `maximum: MAX_GROSS_CENTS` (100000000000) and `fee_bps` by
`maximum: 10000`. Exceeding them is a `400 VALIDATION_ERROR` raised by
schema validation before any handler runs — in particular, an over-maximum
payment never claims its idempotency key.

Close rules: not `open` → `409 AUCTION_NOT_OPEN`; no bids → `409 NO_BIDS`.

## Error model

Every error is `{ "error": { "code": "...", "message": "..." } }` with a
stable machine-readable code. Messages never contain SQL, constraint names
or driver details.

| Status | Codes                                                                                                                                                                                                                                                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `VALIDATION_ERROR` (schema/type failures), `MISSING_TEST_RUN_ID`, `MISSING_IDEMPOTENCY_KEY`                                                                                                                                                                                                                                     |
| `404`  | `NOT_FOUND`                                                                                                                                                                                                                                                                                                                     |
| `409`  | `AUCTION_NOT_OPEN`, `NO_BIDS`, `AUCTION_NOT_CLOSED`, `ALREADY_SETTLED`, `IDEMPOTENCY_CONFLICT`, `SETTLEMENT_CONFLICT`, `INVOICE_CONFLICT`, `CONFLICT`, `INVALID_AUCTION_STATE`                                                                                                                                                  |
| `422`  | `BID_BELOW_STARTING_PRICE`, `BID_NOT_HIGHER`, `AMOUNT_MISMATCH`, `INVALID_STARTING_PRICE`, `INVALID_AMOUNT`, `AMOUNT_TOO_LARGE`, `INVALID_FEE_BPS`, `INVALID_EMAIL`, constraint violations mapped from migration `004` names (`SETTLEMENT_CONSERVATION_VIOLATION`, `INVOICE_TOTAL_VIOLATION`, `INVOICE_BREAKDOWN_VIOLATION`, …) |
| `500`  | `INTERNAL_ERROR` (sanitized; unexpected DB errors never leak SQL text)                                                                                                                                                                                                                                                          |

Known PostgreSQL errors are mapped **by constraint name** (migration `004`
gave the auto-generated names descriptive ones for exactly this), and
money-module typed errors map to `422`s. The DB triggers/CHECKs are a second
line of defense: the API rejects first with a clean business error, and a
test bypasses the API with raw SQL to prove the DB still blocks.

## Payment endpoint: transaction shape and check order

`POST /auctions/:id/payments` runs **one short transaction at READ
COMMITTED** (the PostgreSQL default — never REPEATABLE READ/SERIALIZABLE
here):

1. **Claim the key first.** `INSERT INTO idempotency_keys … ON CONFLICT
(test_run_id, idempotency_key) DO NOTHING`, using a freshly generated
   settlement id as `resource_id` (`resource_type = 'settlement'`).
   `payload_hash` is the SHA-256 hex of the canonical JSON
   `{"auction_id":"<id>","amount_cents":N}` — the auction id is part of the
   payload, so the same key + same amount on a different auction conflicts
   by design at the hash comparison; `amount_cents` is also stored, and a
   defensive `settlement.auction_id` comparison backstops the replay path.
2. **Re-read with a separate SELECT.** If the INSERT inserted nothing, a
   separate `SELECT` reads the existing row _after_ the INSERT statement:
   - hash differs → `409 IDEMPOTENCY_CONFLICT` (same key, different amount);
   - hash matches → **replay**: the settlement is read from `settlements`
     via the row's `resource_id` and the invoice from `invoices` by
     `auction_id`, and that rebuilt body is returned with `200` +
     `Idempotent-Replay: true`. A replay can never diverge from the
     database because it is never stored as JSON. (If the stored settlement
     belongs to a different auction, that's also `409 IDEMPOTENCY_CONFLICT`.)
3. **New key only:** lock the auction row scoped to this run (`404` if not
   in this run) → status checks (`open` → `409 AUCTION_NOT_CLOSED`;
   `settled` → `409 ALREADY_SETTLED`) → `amount_cents != gross_cents` →
   `422 AMOUNT_MISMATCH` → compute settlement/invoice with the money module
   only → insert settlement + invoice → move `closed -> settled`
   (the migration `003` gate sees both rows in the same transaction) → commit.

### Why the re-read works, and why REPEATABLE READ would break it

With ten simultaneous identical payments, the winner's claim INSERT holds an
uncommitted speculative insertion on the UNIQUE index. Each loser's claim
INSERT _blocks_ on that index until the winner's transaction commits or
rolls back. At **READ COMMITTED**, the loser's subsequent plain `SELECT`
starts a new snapshot after the INSERT returns, so it sees the winner's now
committed idempotency row (and the committed settlement/invoice behind
`resource_id`) and replays correctly. Under **REPEATABLE READ**, the loser's
snapshot is fixed at its first statement — it would never see the winner's
row, the re-read would find nothing (or fail with a serialization error),
and correct replays would be impossible. READ COMMITTED's per-statement
snapshots are exactly the semantics this flow needs; the auction row lock
(and the UNIQUE constraints) provide the actual synchronization.

### Failed payments never burn the key

The idempotency row is inserted **inside the payment transaction**. Any
failure — `422 AMOUNT_MISMATCH`, `409 AUCTION_NOT_CLOSED`, `404`, … — rolls
the whole transaction back, including the claim. Retrying with the same key
after fixing the problem therefore behaves as a first attempt, not a
conflict. Tests prove both: wrong-amount-then-correct-amount, and
pay-while-open → close → pay with the same key.

### Simultaneous payments with different keys

Each request claims its own key, then locks the auction row `FOR UPDATE`.
The lock winner settles and commits; the losers then read the row as
`settled` and fail with exactly **`409 ALREADY_SETTLED`** (this is the code
the check order produces — the status check runs before any insert).
Exactly one settlement and one invoice survive. If the row lock were
removed, losers would instead surface the mapped `409 SETTLEMENT_CONFLICT`
from the `settlements_auction_id_key` UNIQUE violation — a _different_
observable code, which is how the test detects a missing lock.

## Structured logs

Fastify's JSON logger, one line per business event (request logging off):
`auction.created`, `bid.accepted`, `bid.rejected`, `auction.closed`,
`payment.settled`, `payment.replayed`, `payment.conflict`. Fields include
`event`, `test_run_id`, `auction_id`, `request_id` and the relevant
`*_cents` values (commission/settlement are logged unsanitized numbers of
cents — synthetic data only, never anything else). This is the
CloudWatch-style shape the Phase 4 batch handler reuses.
