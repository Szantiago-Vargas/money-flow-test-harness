# Mutation checks

Manual mutation testing, actually performed against this suite on 2026-12-11.
Mutations #1–#5 ran against the original baseline (`npm test` green, 58 tests
— 18 unit + 40 db); mutation #6 is a follow-up run after migration `002` added
three DB tests (61-test baseline). Each mutation was applied, the relevant
suite was run, the failure was recorded, and the change was reverted
(`git checkout -- <file>`). DB mutations also need a fresh database
(`docker compose down -v`) because the migration runner correctly refuses to
run a modified, already-applied migration — see row #5.

| #         | Deliberate bug                                                                                                                                                                      | Which test(s) went red (real result)                                                                                                                                                                                                                                                                |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1         | Round-half-up → plain floor: `+ 5_000` removed from `calcCommissionCents` in `src/money/money.ts`                                                                                   | `test:unit`: **3 failed / 15 passed** — `rounds an exact .5 up (gross 50 at 100 bps)`, `rounds 1 cent at 5000 bps`, and `commission matches the documented integer formula for every case`                                                                                                          |
| 2         | Off-by-one in the rounding term: `+ 5_000` → `+ 4_999`                                                                                                                              | `test:unit`: **3 failed / 15 passed** — same three tests as #1. The exact-.5 boundary cases are the only ones a 1-unit change to the rounding term can flip, which is why they are pinned explicitly                                                                                                |
| 3         | Conservation CHECK dropped from `settlements` (`gross = commission + seller_settlement`) in `migrations/001_init.sql`, fresh DB, re-migrate                                         | `test:db`: **1 failed / 39 passed** — `rejects a settlement that is off by one cent (conservation CHECK)`; the tampered insert now succeeds                                                                                                                                                         |
| 4         | Settled-guard trigger removed (`auctions_settled_guard` on `auctions`) in `migrations/001_init.sql`, fresh DB, re-migrate                                                           | `test:db`: **2 failed / 38 passed** — `blocks UPDATE of a settled auction by default` and `blocks DELETE of a settled auction by default`                                                                                                                                                           |
| 5 (bonus) | Checksum drift: reverting mutation #4 left the file different from the already-applied (mutated) migration                                                                          | `db:migrate` **fails loudly (exit 1)** — `Migration 001_init.sql was already applied but its checksum changed … Applied migrations are immutable: add a new migration instead.`                                                                                                                     |
| 6         | Reverse winner CHECK dropped (`auctions_open_no_winner_check`: open auctions must carry no winner/gross) from `migrations/002_auctions_open_winner_check.sql`, fresh DB, re-migrate | `test:db`: **3 failed / 40 passed** — `rejects creating an open auction that already carries a gross_cents`, `rejects setting gross_cents on an open auction (reverse CHECK)`, and `rejects setting winning_bid_id on an open auction (reverse CHECK)`; open auctions can carry winner fields again |

After reverting mutation #6 and recreating the database
(`docker compose down -v && npm run db:up && npm run db:migrate` — both
migrations apply, then a second `db:migrate` skips both by checksum), the full
suite is green again: `npm test` — 5 files, **61 passed** (18 unit + 43 db).

Takeaway for reviewers: realistic money bugs (wrong rounding, a missing
conservation CHECK, a missing terminal-state guard) each turn a specific,
named test red — they do not fail silently.
