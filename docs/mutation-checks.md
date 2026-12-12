# Mutation checks

Manual mutation testing, actually performed against this suite on 2026-12-11.
Mutations #1–#5 ran against the original baseline (`npm test` green, 58 tests
— 18 unit + 40 db); mutation #6 is a follow-up run after migration `002` added
three DB tests (61-test baseline); mutations #7–#12 ran after the `003`
hardening pass (103-test baseline — 32 unit + 71 db); mutations #13–#15 ran
after the test-quality pass (105-test baseline — 32 unit + 73 db). Each mutation was applied, the relevant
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

After reverting mutation #15 and recreating the database
(`docker compose down -v && npm run db:up && npm run db:migrate` — migrations
`001`–`003` apply, then a second `db:migrate` skips all three by checksum),
the full suite is green again: `npm test` — 8 files, **105 passed**
(32 unit + 73 db).

Takeaway for reviewers: realistic money bugs (wrong rounding, a missing
conservation CHECK, a missing terminal-state guard) each turn a specific,
named test red — they do not fail silently.
