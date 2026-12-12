-- 001_init.sql — initial schema for the money-flow test harness.
--
-- Synthetic data only. Every business row carries test_run_id, which also
-- acts as the tenant/namespace for idempotency keys (see docs/money-contract.md).
-- MAX_GROSS_CENTS = 100000000000 mirrors MAX_GROSS_CENTS in src/money/money.ts:
-- the database must never hold a value the money module would reject.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- SQL commission function: identical integer formula to the TypeScript
-- calcCommissionCents, so tests can prove parity (rounding is NOT a CHECK).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION calc_commission_cents(gross bigint, fee_bps int)
RETURNS bigint
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF gross IS NULL OR fee_bps IS NULL THEN
    RAISE EXCEPTION 'calc_commission_cents: inputs must not be null';
  END IF;
  IF gross < 0 OR gross > 100000000000 THEN
    RAISE EXCEPTION 'calc_commission_cents: gross_cents % out of range [0, 100000000000]', gross;
  END IF;
  IF fee_bps < 0 OR fee_bps > 10000 THEN
    RAISE EXCEPTION 'calc_commission_cents: fee_bps % out of range [0, 10000]', fee_bps;
  END IF;
  RETURN (gross * fee_bps + 5000) / 10000;
END;
$$;

-- ---------------------------------------------------------------------------
-- auctions: open -> closed -> settled. fee_bps is fixed at creation:
-- there is deliberately no code path (or test) that updates it.
-- winning_bid_id / gross_cents stay NULL while open.
-- ---------------------------------------------------------------------------
CREATE TABLE auctions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  test_run_id       text NOT NULL,
  seller_email      text NOT NULL CHECK (position('@example.com' IN seller_email) > 0),
  title             text NOT NULL CHECK (length(title) > 0),
  status            text NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'closed', 'settled')),
  fee_bps           int  NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  starting_price_cents bigint NOT NULL
                    CHECK (starting_price_cents > 0 AND starting_price_cents <= 100000000000),
  winning_bid_id    uuid,
  gross_cents       bigint
                    CHECK (gross_cents IS NULL OR (gross_cents >= 0 AND gross_cents <= 100000000000)),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, test_run_id),
  -- Winner integrity: a non-open auction must name its winning bid and gross.
  CHECK (status = 'open' OR (winning_bid_id IS NOT NULL AND gross_cents IS NOT NULL))
);

CREATE INDEX auctions_test_run_id_idx ON auctions (test_run_id);

-- ---------------------------------------------------------------------------
-- bids. UNIQUE (id, auction_id) is the target of the composite FK from
-- auctions.winning_bid_id, which proves the winning bid belongs to the
-- same auction. The FK is added after bids exists (circular reference);
-- the column stays nullable and the FK is DEFERRABLE so a close can be
-- applied inside one transaction in any statement order.
-- ---------------------------------------------------------------------------
CREATE TABLE bids (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  test_run_id    text NOT NULL,
  auction_id     uuid NOT NULL,
  bidder_email   text NOT NULL CHECK (position('@example.com' IN bidder_email) > 0),
  amount_cents   bigint NOT NULL
                 CHECK (amount_cents > 0 AND amount_cents <= 100000000000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, auction_id),
  FOREIGN KEY (auction_id, test_run_id)
    REFERENCES auctions (id, test_run_id) ON DELETE CASCADE
);

CREATE INDEX bids_test_run_id_idx ON bids (test_run_id);
CREATE INDEX bids_auction_id_idx ON bids (auction_id, created_at);

ALTER TABLE auctions
  ADD CONSTRAINT auctions_winning_bid_fk
  FOREIGN KEY (winning_bid_id, id) REFERENCES bids (id, auction_id)
  DEFERRABLE INITIALLY DEFERRED;

-- ---------------------------------------------------------------------------
-- settlements: at most one per auction. fee_bps is a snapshot taken at
-- settlement time, so reconciliation can recompute from this row alone.
-- ---------------------------------------------------------------------------
CREATE TABLE settlements (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  test_run_id               text NOT NULL,
  auction_id                uuid NOT NULL UNIQUE,
  fee_bps                   int NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  gross_cents               bigint NOT NULL
                            CHECK (gross_cents >= 0 AND gross_cents <= 100000000000),
  commission_cents          bigint NOT NULL
                            CHECK (commission_cents >= 0 AND commission_cents <= 100000000000),
  seller_settlement_cents   bigint NOT NULL
                            CHECK (seller_settlement_cents >= 0 AND seller_settlement_cents <= 100000000000),
  created_at                timestamptz NOT NULL DEFAULT now(),
  CHECK (gross_cents = commission_cents + seller_settlement_cents),
  FOREIGN KEY (auction_id, test_run_id)
    REFERENCES auctions (id, test_run_id) ON DELETE CASCADE
);

CREATE INDEX settlements_test_run_id_idx ON settlements (test_run_id);

-- ---------------------------------------------------------------------------
-- invoices: at most one per auction.
-- ---------------------------------------------------------------------------
CREATE TABLE invoices (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  test_run_id         text NOT NULL,
  auction_id          uuid NOT NULL UNIQUE,
  invoice_number      text NOT NULL CHECK (length(invoice_number) > 0),
  gross_cents         bigint NOT NULL
                      CHECK (gross_cents >= 0 AND gross_cents <= 100000000000),
  commission_cents    bigint NOT NULL
                      CHECK (commission_cents >= 0 AND commission_cents <= 100000000000),
  seller_net_cents    bigint NOT NULL
                      CHECK (seller_net_cents >= 0 AND seller_net_cents <= 100000000000),
  invoice_total_cents bigint NOT NULL
                      CHECK (invoice_total_cents >= 0 AND invoice_total_cents <= 100000000000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (test_run_id, invoice_number),
  CHECK (invoice_total_cents = gross_cents),
  CHECK (gross_cents = commission_cents + seller_net_cents),
  FOREIGN KEY (auction_id, test_run_id)
    REFERENCES auctions (id, test_run_id) ON DELETE CASCADE
);

CREATE INDEX invoices_test_run_id_idx ON invoices (test_run_id);

-- ---------------------------------------------------------------------------
-- idempotency_keys: UNIQUE (test_run_id, idempotency_key).
-- test_run_id is the tenant/namespace: the same key in two different runs
-- is two different keys, which is what makes parallel test runs safe.
-- ---------------------------------------------------------------------------
CREATE TABLE idempotency_keys (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  test_run_id     text NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) > 0),
  operation       text NOT NULL CHECK (length(operation) > 0),
  payload_hash    text NOT NULL CHECK (length(payload_hash) > 0),
  amount_cents    bigint NOT NULL
                  CHECK (amount_cents >= 0 AND amount_cents <= 100000000000),
  resource_type   text,
  resource_id     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (test_run_id, idempotency_key)
);

CREATE INDEX idempotency_keys_test_run_id_idx ON idempotency_keys (test_run_id);

-- ---------------------------------------------------------------------------
-- Guards (triggers).
--
-- Escape hatch (TEST-ONLY, documented in docs/money-contract.md):
-- setting `app.allow_privileged_write = 'on'` with SET LOCAL inside a
-- transaction bypasses the guards below. Production code must never set
-- it. Default behaviour with the setting unset is BLOCKED.
-- ---------------------------------------------------------------------------

-- Settled is terminal: once OLD.status = 'settled' no UPDATE/DELETE is
-- allowed (the closed -> settled transition itself stays allowed).
CREATE OR REPLACE FUNCTION guard_settled_auction()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.allow_privileged_write', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'settled' THEN
    RAISE EXCEPTION 'auction % is settled and cannot be modified or deleted', OLD.id
      USING ERRCODE = 'raise_exception';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER auctions_settled_guard
BEFORE UPDATE OR DELETE ON auctions
FOR EACH ROW EXECUTE FUNCTION guard_settled_auction();

-- Append-only: settlements and invoices can never be UPDATEed or DELETEd.
CREATE OR REPLACE FUNCTION guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.allow_privileged_write', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only: UPDATE/DELETE require the privileged-write escape hatch',
    TG_TABLE_NAME
    USING ERRCODE = 'raise_exception';
END;
$$;

CREATE TRIGGER settlements_append_only
BEFORE UPDATE OR DELETE ON settlements
FOR EACH ROW EXECUTE FUNCTION guard_append_only();

CREATE TRIGGER invoices_append_only
BEFORE UPDATE OR DELETE ON invoices
FOR EACH ROW EXECUTE FUNCTION guard_append_only();

-- No bids on a closed or settled auction.
CREATE OR REPLACE FUNCTION guard_bid_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  auction_status text;
BEGIN
  SELECT status INTO auction_status FROM auctions WHERE id = NEW.auction_id;
  IF NOT FOUND THEN
    RETURN NEW; -- let the FK raise the proper error for a missing auction
  END IF;
  IF auction_status <> 'open' THEN
    RAISE EXCEPTION 'auction % is not open (status = %), bids are rejected', NEW.auction_id, auction_status
      USING ERRCODE = 'raise_exception';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bids_open_only
BEFORE INSERT ON bids
FOR EACH ROW EXECUTE FUNCTION guard_bid_insert();
