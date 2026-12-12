# Mutation checks

Manual mutation testing, actually performed against this suite on 2026-12-11.
Mutations #1–#5 ran against the original baseline (`npm test` green, 58 tests
— 18 unit + 40 db); mutation #6 is a follow-up run after migration `002` added
three DB tests (61-test baseline); mutations #7–#12 ran after the `003`
hardening pass (103-test baseline — 32 unit + 71 db); mutations #13–#15 ran
after the test-quality pass (105-test baseline — 32 unit + 73 db); mutations
#16–#20 target the Phase 2 API (138-test baseline — 32 unit + 73 db + 33 api).
mutations #21–#23 ran after the Phase 2 review fixes (145-test baseline —
32 unit + 73 db + 40 api); mutations #24–#27 target the Phase 3 UI/E2E
(145 `npm test` tests + 14 Playwright cases per browser); mutations #31–#36
target the Phase 4 reconciliation handler (172-test baseline — 32 unit +
73 db + 40 api + 27 recon); mutations #37–#38 ran after the Part A test-gap
fixes (186-test baseline). Each mutation was applied, the relevant
suite was run, the failure was recorded, and the change was reverted
(`git checkout -- <file>`).

**SQL mutations require a fresh database.** The migration runner's checksum
guard refuses to run an edited, already-applied migration (row #5), so every
SQL mutation below was performed against a recreated database
(`docker compose down -v && npm run db:up && npm run db:migrate`) with the
mutated file applied from scratch — then the file was reverted and the
database recreated again. Mutating a migration and re-running `db:migrate`
against the old database proves nothing about the test suite; it only hits
the checksum guard.

| #         | Deliberate bug                                                                                                                                                                      | Which test(s) went red (real result)                                                                                                                                                                                                                                                                |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1         | Round-half-up → plain floor: `+ 5_000` removed from `calcCommissionCents` in `src/money/money.ts`                                                                                   | `test:unit`: **3 failed / 15 passed** — `rounds an exact .5 up (gross 50 at 100 bps)`, `rounds 1 cent at 5000 bps`, and `commission matches the documented integer formula for every case`                                                                                                          |
| 2         | Off-by-one in the rounding term: `+ 5_000` → `+ 4_999`                                                                                                                              | `test:unit`: **3 failed / 15 passed** — same three tests as #1. The exact-.5 boundary cases are the only ones a 1-unit change to the rounding term can flip, which is why they are pinned explicitly                                                                                                |
| 3         | Conservation CHECK dropped from `settlements` (`gross = commission + seller_settlement`) in `migrations/001_init.sql`, fresh DB, re-migrate                                         | `test:db`: **1 failed / 39 passed** — `rejects a settlement that is off by one cent (conservation CHECK)`; the tampered insert now succeeds                                                                                                                                                         |
| 4         | Settled-guard trigger removed (`auctions_settled_guard` on `auctions`) in `migrations/001_init.sql`, fresh DB, re-migrate                                                           | `test:db`: **2 failed / 38 passed** — `blocks UPDATE of a settled auction by default` and `blocks DELETE of a settled auction by default`                                                                                                                                                           |
| 5 (bonus) | Checksum drift: reverting mutation #4 left the file different from the already-applied (mutated) migration                                                                          | `db:migrate` **fails loudly (exit 1)** — `Migration 001_init.sql was already applied but its checksum changed … Applied migrations are immutable: add a new migration instead.`                                                                                                                     |
| 6         | Reverse winner CHECK dropped (`auctions_open_no_winner_check`: open auctions must carry no winner/gross) from `migrations/002_auctions_open_winner_check.sql`, fresh DB, re-migrate | `test:db`: **3 failed / 40 passed** — `rejects creating an open auction that already carries a gross_cents`, `rejects setting gross_cents on an open auction (reverse CHECK)`, and `rejects setting winning_bid_id on an open auction (reverse CHECK)`; open auctions can carry winner fields again |

| 7 | `+ 5000` removed **only** in the SQL function `calc_commission_cents` (`migrations/001_init.sql`), fresh DB, re-migrate | `test:db`: **2 failed / 69 passed** — both SQL↔TS parity tests (`matches calcCommissionCents on every boundary case`, `matches calcCommissionCents on 1,200+ seeded cases`); TS itself is untouched, so only the parity test can catch this |
| 8 | `bids_open_only` trigger dropped (`migrations/001_init.sql`), fresh DB, re-migrate | `test:db`: **3 failed / 68 passed** — `rejects a bid on a closed auction`, `rejects a bid on a settled auction`, and the bid-vs-close race test (the bid is never blocked/rejected) |
| 9 | Append-only trigger on `invoices` dropped (`migrations/001_init.sql`), fresh DB, re-migrate | `test:db`: **1 failed / 70 passed** — `blocks UPDATE and DELETE on invoices by default` |
| 10 | `MAX_GROSS_CENTS` guard removed from `src/money/money.ts` | `test:unit`: **1 failed / 31 passed** — `throws AmountTooLargeError just above the maximum gross` |
| 11 | `FOR SHARE` lock removed from `guard_bid_insert` (`migrations/003_hardening.sql`), fresh DB, re-migrate | `test:db`: **2 failed / 69 passed** — the bid-vs-close race test fails with `bidder connection was never observed blocked on a lock` (10 s poll deadline; the bid completes against the stale `open` snapshot instead of blocking). Collateral: `blocks TRUNCATE auctions…` also failed in the full parallel run, waiting on the closer transaction the mutated test holds open until its deadline; in a 2-file subset it passed (9.7 s). Timing collateral of the mutation, not a coverage gap in the truncate guard |
| 12 | Status-transition rule removed from `guard_auction_update` (`migrations/003_hardening.sql`), fresh DB, re-migrate | `test:db`: **1 failed / 70 passed** — `rejects open -> settled (skipping closed)`; the direct hop succeeds again |

| 13 | Only the `closed -> open` rule removed from the transition trigger (allowed list in `guard_auction_update`, `migrations/003_hardening.sql`), fresh DB, re-migrate | `test:db`: **1 failed / 72 passed** — `rejects closed -> open`. The UPDATE is still rejected, but by the winner-freeze rule (`winning_bid_id and gross_cents are immutable once the auction leaves open`), so the exact-message assertion (`invalid status transition closed -> open`) goes red: the tightened test pins the transition rule itself, not just any rejection |
| 14 | Immutability of `fee_bps` removed from `guard_auction_update` (`migrations/003_hardening.sql`), fresh DB, re-migrate | `test:db`: **1 failed / 72 passed** — `rejects changing fee_bps after creation`; the UPDATE now succeeds |
| 15 | `invoices_no_truncate` trigger dropped (`migrations/003_hardening.sql`), fresh DB, re-migrate | `test:db`: **2 failed / 71 passed** — `blocks TRUNCATE invoices CASCADE…` (scratch DB) and `has a BEFORE TRUNCATE statement trigger on auctions, settlements and invoices` (shared DB, `pg_trigger` existence test). Suite duration **2.01 s**: no AccessExclusive stall, and the now-unblocked TRUNCATE only ever hit the disposable scratch database |

Note on #7: a first attempt was invalid — it ran against a stale database
(local port-forwarding anomaly on this machine) and misleadingly passed
71/71. It was discarded, rerun against a verified fresh database, and produced
the result above.

| 16 | Payload-hash comparison skipped in the payment replay path (`src/api/app.ts`) | `test:api` idempotency file: **1 failed / 5 passed** — `same key + different amount -> 409 IDEMPOTENCY_CONFLICT…` (the different amount is treated as a replay instead) |
| 17 | `FOR UPDATE` row lock removed from the payment path only (`src/api/app.ts`) | `test:api` concurrency file: **2 failed / 3 passed** — the deterministic lock-wait test (`payment waits on SELECT ... FOR UPDATE when the auction row is locked elsewhere`) goes red every run (10 s poll deadline: the payment never waits on the lock), and different-keys test (b) _also_ failed in that run with losers surfacing `SETTLEMENT_CONFLICT` instead of `ALREADY_SETTLED`. Honest caveat: (b) **alone is timing-flaky under this mutation** — in several runs losers read the row after the winner committed, still got `409 ALREADY_SETTLED`, and (b) stayed green (observed 2 green / 1 red across repeated targeted runs). That was a real test gap in (b); the lock-wait test closes it deterministically, which is why it was added |
| 18 | Commission computed with float percentage + floor in the API (`Math.floor(gross * (fee_bps / 10_000))`) instead of the money module | `test:api` rounding file: **2 failed / 4 passed** — `gross=50 fee_bps=100 -> commission 1 (exact .5 rounds up)` and `gross=12345 fee_bps=678 -> commission 837 (836.991 -> 837)` |
| 19 | API-level "bid must be strictly higher" check removed (`src/api/app.ts`) | `test:api` state-machine + concurrency files: **2 failed / 12 passed** — `bid not strictly higher… -> 422 BID_NOT_HIGHER` and concurrency (c) simultaneous equal bids |
| 20 | "`amount_cents` must equal gross" check removed from payments (`src/api/app.ts`) | `test:api` state-machine + idempotency files: **2 failed / 13 passed** — `pay with wrong amount -> 422 AMOUNT_MISMATCH…` and `failed payment does not burn the key: wrong amount 422, same key + correct amount -> 201` |

| 21 | `auction_id` removed from the payment payload hash (`src/api/app.ts`: back to `{"amount_cents":N}`) | `test:api` idempotency file: **1 failed / 6 passed** — the cross-auction test. Same key + same amount on a different auction now passes the hash comparison and is only stopped by the defensive `settlement.auction_id` backstop (different message: `…used for another auction` vs the by-design `…different payload`), so the exact-message assertion goes red precisely because the conflict is no longer _by payload design_ |
| 22 | Schema `maximum: MAX_GROSS_CENTS` removed from `amount_cents` (bid + payment schemas, `src/api/app.ts`) | `test:api` state-machine file: **2 failed / 11 passed** — both `amount_cents = MAX_GROSS_CENTS + 1 -> 400` tests (bid surfaces a mapped 422 from the DB CHECK, payment surfaces `422 AMOUNT_MISMATCH`, instead of schema `400 VALIDATION_ERROR`) |
| 23 | `ORDER BY amount_cents DESC` dropped from the close endpoint's winner query (`src/api/app.ts`; earliest bid wins instead) | `test:api` happy-path + state-machine + concurrency files: **3 failed / 19 passed** — happy path (highest bid was last), `close picks the highest bid even when it is neither first nor last` (direct-SQL bids 12000/18000/15000, added for this mutation), and deterministic race (ii) bid-first (close picks the earlier 12000 bid instead of the queued 15000) |

| 24 | UI displays a browser-computed floor commission (`Math.floor(gross_cents * fee_bps / 10_000)`) instead of the API's `commission_cents` (`ui/src/App.tsx`, display only) | E2E chromium rounding file: **2 failed / 3 passed** — the exact-.5 case and the 836.991 case. The comparison that catches it is **UI-displayed cents vs API/DB**: the captured raw API JSON already equals the DB/oracle values (those assertions pass), then the displayed integer differs. The happy path (exact 1500) cannot catch it, which is precisely why the rounding cases exist |
| 25 | API skips the `closed -> settled` UPDATE in the payment transaction (`src/api/app.ts`) | E2E chromium happy path: **1 failed** — DB assertion `status = settled` (the row stays `closed` while the API body/UI claim `settled`). (A first attempt removed only part of the statement and broke API startup — invalid run, discarded and repeated with the complete statement removed) |
| 26 | UI generates a **new** Idempotency-Key on every Pay submit (`ui/src/App.tsx`) | E2E chromium idempotency file: **1 failed / 1 passed** originally — the sequential re-submit test went red (`ALREADY_SETTLED` visible). **Re-run after Part A hardening** (dblclick now captures outgoing keys and the UI no longer disables/guards in-flight submits): the dblclick test goes red **by itself** (`new Set(keys).size` expected 1, received 2), and the sequential test remains red — both idempotency tests are now decisive against this mutation |
| 27 | `X-Test-Run-Id` header removed from the UI's initial auction load request (`ui/src/App.tsx`, `?auction=` fetch only) | E2E chromium isolation file: **1 failed** — expected error code `NOT_FOUND`, received `MISSING_TEST_RUN_ID` |

| 28 | `X-Test-Run-Id` header removed from the **bids** request only (`ui/src/App.tsx` `apiFetch`, path-filtered) | E2E chromium full-flow + state-machine files: **4 failed / 1 passed** — every bid-dependent test fails (bid returns 400, UI error-code `MISSING_TEST_RUN_ID`, bid list stays empty); only the no-bid close test passes, which never bids |
| 29 | `X-Test-Run-Id` header removed from the **close** request only | E2E chromium full-flow: **1 failed** — close returns 400 (`MISSING_TEST_RUN_ID`), status stays `open`, the `closed` web-first assertion times out |
| 30 | `X-Test-Run-Id` header removed from the **payments** request only | E2E chromium full-flow: **1 failed** — payment returns 400 (`MISSING_TEST_RUN_ID`), the result panel never appears (web-first visibility assertion times out) |

Together with #27 (initial load) every UI route's run-id header is covered
by a mutation-proven test: initial GET (#27), bids (#28), close (#29),
payments (#30); create-auction uses the same shared `apiFetch` header and
every flow above breaks at creation if it is removed.

| 31 | Commission recomputed with floor (`Math.floor(gross * fee_bps / 10_000)`) instead of `calcCommissionCents` in the handler (`src/recon/handler.ts`) | `test:recon` handler file: **10 failed / 5 passed** — the clean 12345@678 case (expected 837) false-positives, and the tamper/missing/batch/gross/isolation/log tests cascade from the wrong expected value |
| 32 | `test_run_id` filter dropped from the handler's **auctions** query (`src/recon/handler.ts`) | `test:recon` parallel-isolation test: **1 failed** — run A's report now also contains run B's settled auction and its `MISSING_INVOICE` discrepancy |
| 33 | Gross-vs-winning-bid check removed (`src/recon/handler.ts` §3b) | `test:recon` gross-vs-bid test: **1 failed** — the tampered `auctions.gross_cents` (+1) goes unreported |
| 34 | Invoice-vs-settlement breakdown check removed (`src/recon/handler.ts` §4) | `test:recon` invoice-only tamper test (ii): **1 failed** — the 1-cent invoice move is no longer reported |
| 35 | Handler trusts the stored commission instead of recomputing (`expected = dbSettlement.commission_cents`) | `test:recon` settlement-only tamper test (i): **1 failed** — `SETTLEMENT_COMMISSION_MISMATCH` disappears (the invoice-breakdown shadow appears instead, a different code than asserted) |
| 36 | `READ ONLY` removed from the handler transaction (`BEGIN` instead of `BEGIN TRANSACTION READ ONLY`) | `test:recon` read-only proof test: **1 failed** — the write attempt is no longer rejected with `read-only transaction` |

| 37 | Handler bypasses `withReadOnlyTransaction` and issues queries via `pool.query` directly (`src/recon/handler.ts`) | `test:recon` observability test: **1 failed** — the wrapping pool records the handler's SELECTs with `transaction_read_only = no-transaction` instead of `on` |
| 38 | Breakdown-suppression removed (`!settlementInternalFailed` dropped from the invoice-vs-settlement check, `src/recon/handler.ts`) | `test:recon` tamper (i) test: **1 failed** — the settlement-only tamper now cascades into an extra `INVOICE_BREAKDOWN_MISMATCH` shadow discrepancy (2 reported instead of exactly 1) |

After reverting mutation #38 against a fresh database
(`docker compose down -v && npm run db:up && npm run db:migrate` — migrations
`001`–`004` apply, then a second `db:migrate` skips all four by checksum),
the full suite is green again: `npm test` — 18 files, **186 passed**
(32 unit + 73 db + 40 api + 41 recon).

Takeaway for reviewers: realistic money bugs (wrong rounding, a missing
conservation CHECK, a missing terminal-state guard) each turn a specific,
named test red — they do not fail silently.
