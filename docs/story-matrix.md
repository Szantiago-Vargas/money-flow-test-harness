# Story matrix

> Phase 1 skeleton: titles and invariants only. Test and SQL-proof columns
> stay `TODO` until the API/UI/E2E/reconciliation phases fill them in.

| Story ID | Invariant                                                                                                                                | Test (unit/E2E) | SQL proof |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------- | --------- |
| US-001   | Seller publishes a sale with a starting price > 0 and a fixed fee_bps                                                                    | TODO            | TODO      |
| US-002   | Bids are accepted only while the auction is open, amount > 0                                                                             | TODO            | TODO      |
| US-003   | Closing requires a winning bid; winner belongs to the same auction                                                                       | TODO            | TODO      |
| US-004   | Commission = round-half-up(gross × fee_bps / 10_000), integer-only                                                                       | TODO            | TODO      |
| US-005   | Settlement conserves money: gross = commission + seller settlement                                                                       | TODO            | TODO      |
| US-006   | Invoice total = gross, split as commission + seller net                                                                                  | TODO            | TODO      |
| US-007   | Settling twice with the same idempotency key creates no second settlement/invoice                                                        | TODO            | TODO      |
| US-008   | Same idempotency key with a different amount is rejected (HTTP 409)                                                                      | TODO            | TODO      |
| US-009   | Settled auctions are terminal; settlements/invoices are append-only                                                                      | TODO            | TODO      |
| US-010   | Parallel runs never collide: every row carries its own test_run_id                                                                       | TODO            | TODO      |
| US-011   | Batch reconciliation detects injected discrepancies (1-cent tamper, missing invoice, duplicate settlement) with exact expected vs actual | TODO            | TODO      |
| US-012   | Full flow (publish → bid → close → settle) passes in Chromium and Firefox, money verified in PostgreSQL                                  | TODO            | TODO      |
