# Batch reconciliation (local, AWS-style boundary)

A Lambda-shaped handler reconciles a batch file of settlement/invoice
records against PostgreSQL and reports every discrepancy with exact
expected vs actual values. Everything is local: no AWS account, no AWS SDK.

> Honesty note: the shape mirrors **S3 → Lambda → PostgreSQL** (object-created
> event → handler → database), but “S3” here is a local filesystem adapter
> and “Lambda” is a plain TypeScript function. Nothing touches AWS.

## Pieces

| Piece           | Where                  | Notes                                                                                                                                                                                                                                      |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Storage adapter | `src/recon/storage.ts` | `StorageAdapter` interface (`get`/`put`/`list`) + `LocalStorageAdapter` under a root dir (default `.local-batches/<bucket>/…`). Keys are validated: `..` segments and absolute paths are rejected. Writes are atomic (temp file + rename). |
| Batch           | `src/recon/batch.ts`   | NDJSON, one settlement/invoice record per line, ordered by `auction_id`. `buildBatchText(pool, test_run_id)` generates it from that run's DB rows (tests use seeded, deterministic fixtures).                                              |
| Handler         | `src/recon/handler.ts` | `createReconHandler({ pool, storage })` returns `handler(event, context)`. Event: `{ bucket, key, test_run_id }` (object-created style). Context: `{ requestId, logLine? }`.                                                               |
| Report          | `src/recon/report.ts`  | Deterministic JSON (see below).                                                                                                                                                                                                            |
| CLI             | `scripts/recon.ts`     | `npm run recon -- --run <id> --key <batch_key> [--bucket <b>]`                                                                                                                                                                             |

## Handler guarantees

- **Provably read-only:** all queries run in `BEGIN TRANSACTION READ ONLY`;
  PostgreSQL rejects any write on that connection (tested directly against
  the same helper the handler uses).
- **Scoped:** every query filters by `test_run_id`; a run never sees
  another run's rows, batches or discrepancies.
- **Deterministic report:** discrepancies sorted by
  `(auction_id, code, field)`; expected/actual are integers (cents/counts)
  or exact strings for non-money fields (`invoice_number`); no timestamps
  or variable parts. Running the handler twice on the same batch yields a
  **byte-identical** report JSON (tested).
- **Idempotent:** the handler writes nothing anywhere.

## Checks and priority order (root-cause de-duplication)

One root cause must produce exactly one discrepancy — never a cascade.
Per auction, checks run in this priority order and later checks are
suppressed when an earlier one already explained the same fact:

1. **Missing rows** (settled auctions): `MISSING_SETTLEMENT` and/or
   `MISSING_INVOICE` — always individual codes, never a combined one.
   (This merges the “missing invoice”, “missing settlement” and
   “settled without rows” checks: a settled auction missing both emits
   exactly those two, in sorted order.)
2. **Duplicate batch records** per auction+type:
   `DUPLICATE_SETTLEMENT_RECORD` / `DUPLICATE_INVOICE_RECORD`
   (expected 1, actual N). Suppresses batch-vs-DB comparisons for that type.
   Honest scope: duplicate _DB_ settlements are impossible — the
   `settlements_auction_id_key` UNIQUE constraint rejects them even under
   the privileged escape hatch (tested). So the duplicate check targets
   the batch, which is the side that can actually contain duplicates.
3. **Internal DB recomputation:** settlement commission recomputed with
   `calcCommissionCents(gross, fee_bps snapshot)`
   (`SETTLEMENT_COMMISSION_MISMATCH`); auction `gross_cents` vs the winning
   bid's amount (`AUCTION_GROSS_VS_WINNING_BID_MISMATCH`); invoice total
   vs its own gross (`INVOICE_TOTAL_MISMATCH`).
4. **Invoice vs settlement breakdown:** invoice commission/gross vs the
   settlement's — **suppressed when the settlement commission already
   failed recomputation**, because the tampered commission is the root
   cause and the breakdown difference is its shadow.
5. **Batch vs DB:** field-by-field comparison, suppressed for a record
   type whose DB row already failed an internal check, and when the DB
   row is missing (rule 1 already reported it).

## Coverage: every code and field has a provoking test

| Code                                                                                                  | Provoked by                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SETTLEMENT_COMMISSION_MISMATCH`                                                                      | `handler.test.ts` tamper (i): 1¢ moved in settlements only                                                                                                                                               |
| `INVOICE_TOTAL_MISMATCH`                                                                              | `handler-branches.test.ts` stub-pool test — the DB CHECK (`invoices_total_equals_gross_check`) makes this row impossible in real Postgres, so the branch is proven with a stub pool returning such a row |
| `INVOICE_BREAKDOWN_MISMATCH`                                                                          | `handler.test.ts` tamper (ii): 1¢ moved in invoices only                                                                                                                                                 |
| `MISSING_SETTLEMENT`                                                                                  | `handler.test.ts` missing-settlement and missing-both tests                                                                                                                                              |
| `MISSING_INVOICE`                                                                                     | `handler.test.ts` missing-invoice and missing-both tests                                                                                                                                                 |
| `DUPLICATE_SETTLEMENT_RECORD`                                                                         | `handler.test.ts` duplicate batch line; DB-side impossibility proven in the read-only describe block                                                                                                     |
| `DUPLICATE_INVOICE_RECORD`                                                                            | `handler-branches.test.ts` duplicate invoice line                                                                                                                                                        |
| `AUCTION_GROSS_VS_WINNING_BID_MISMATCH`                                                               | `handler.test.ts` gross tampered +1                                                                                                                                                                      |
| `BATCH_VS_DB_MISMATCH` field `gross_cents` (settlement)                                               | `handler.test.ts` batch amount +1                                                                                                                                                                        |
| `BATCH_VS_DB_MISMATCH` fields `fee_bps`, `commission_cents`, `seller_settlement_cents`                | `handler-branches.test.ts` parametrized field cases                                                                                                                                                      |
| `BATCH_VS_DB_MISMATCH` field `invoice_total_cents`                                                    | `handler.test.ts` batch invoice-total +1                                                                                                                                                                 |
| `BATCH_VS_DB_MISMATCH` fields `invoice_number`, `gross_cents`, `commission_cents`, `seller_net_cents` | `handler-branches.test.ts` parametrized field cases                                                                                                                                                      |
| `BATCH_VS_DB_MISMATCH` field `auction_id`                                                             | `handler-branches.test.ts`: unknown auction in batch; run B's batch evaluated under run A's id                                                                                                           |
| `BATCH_VS_DB_MISMATCH` fields `settlement` / `invoice` (presence)                                     | `handler-branches.test.ts` closed-auction batch-only case (below)                                                                                                                                        |

### Batch records for a _closed_ (not settled) auction

Exactly what is reported, by state:

- Closed auction **with** its settlement+invoice rows in the DB (the normal
  intermediate state — rows exist before settling, per migration 003) and a
  matching batch → **clean**, with `settled_auctions: 0` and those rows
  counted in `settlements_checked`/`invoices_checked`.
- Closed auction whose batch claims rows the DB no longer has → exactly
  two presence discrepancies (`BATCH_VS_DB_MISMATCH`, fields `invoice` and
  `settlement`, expected `'present in DB'`, actual `'missing'`). For a
  _settled_ auction the same fact is reported as `MISSING_*` instead and
  this presence branch stays silent (no double-report).

### Suppression trade-off (deliberate)

Root-cause suppression (rule 4/5 in the priority order) means one root
cause yields **one** discrepancy. The deliberate trade-off: a _second,
independent_ tamper hiding behind a suppressed check (e.g. an invoice
breakdown error sitting behind a wrong settlement commission) is **not**
reported in the same run — it is revealed on the next run once the first
discrepancy is fixed. That was chosen over cascade reporting because
cascades produce misleading multi-discrepancy reports where every entry
after the first is a shadow of the same root cause, hiding what to fix
first. Reconciliation is therefore an iterative loop: fix the top
discrepancy (the report is sorted by auction/code/field), re-run, repeat
until clean.

`expected`/`actual` are integers (cents, or counts for missing/duplicate
codes) **except** `invoice_number` (exact string) and the presence cases
(`auction_id`, `settlement`, `invoice`), whose expected/actual are the
exact strings `'present in DB'` / `'missing'`.

## Why the tamper test moves a cent instead of breaking the sum

The DB CHECKs guarantee _internal_ consistency:
`gross = commission + seller`. Moving 1 cent between commission and
seller_settlement (settlements only) or commission and seller_net
(invoices only) keeps every CHECK green — the rows are internally
consistent but _wrong_. Only recomputation catches it: the stored
commission no longer equals `round_half_up(gross × fee_bps / 10_000)`.
That is the deliberate division of labour: **the CHECK catches the simple
case (a sum that doesn't add up); reconciliation catches the
consistent-but-wrong case (a sum that adds up to the wrong split).**
Injection helpers for these scenarios live only under `tests/recon/`
(never in `src/`) and use the test-only privileged escape hatch inside a
transaction, each under its own `test_run_id`.

## Report shape

```json
{
  "test_run_id": "run-…",
  "bucket": "recon-batches",
  "key": "batch-run-….ndjson",
  "status": "clean",
  "counts": {
    "batch_records": 2,
    "settled_auctions": 1,
    "settlements_checked": 1,
    "invoices_checked": 1,
    "discrepancies": 0
  },
  "discrepancies": [
    {
      "code": "SETTLEMENT_COMMISSION_MISMATCH",
      "auction_id": "…",
      "field": "commission_cents",
      "expected": 837,
      "actual": 838
    }
  ]
}
```

## Logs

JSON lines (same field names as the API logs: `event`, `test_run_id`,
`request_id`, `*_cents` where applicable): `reconciliation.started`,
one `reconciliation.discrepancy` per discrepancy, and
`reconciliation.completed` with counts. The writer is injectable via the
handler context (`logLine`); tests capture lines in memory.

## CLI

```bash
npm run recon -- --run <test_run_id> --key <batch_key>
```

The batch must already exist in the local store under
`<RECON_BATCH_DIR|./.local-batches>/recon-batches/<batch_key>` (tests
generate it with `buildBatchText`). Exit codes: **0** clean, **1**
discrepancies found, **2** execution error (bad arguments, batch not
found, malformed batch, DB unreachable). The report JSON goes to
**stdout**; structured log lines go to **stderr** so they never mix.
