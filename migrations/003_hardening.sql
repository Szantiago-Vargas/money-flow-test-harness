-- 003_hardening.sql — DB-level state machine, race-safe bids, anchored
-- email boundary, and TRUNCATE guards.
--
-- Deliberately NOT enforced here (cross-table amount equality with the
-- winning bid / between settlement, invoice and auction): those checks are
-- left to the reconciliation handler (Phase 4) so it has real discrepancies
-- to detect. See docs/money-contract.md.
--
-- All guards respect the test-only escape hatch
-- `app.allow_privileged_write = 'on'` (SET LOCAL in a transaction).
-- Default behaviour with the setting unset is BLOCKED.

-- ---------------------------------------------------------------------------
-- Auctions: allowed transitions are open -> closed, closed -> settled, or
-- no status change. Everything else (open -> settled, closed -> open,
-- anything out of settled) is rejected. Structural columns are immutable
-- after creation, and winning_bid_id/gross_cents freeze once the auction
-- leaves 'open'.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_auction_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.allow_privileged_write', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.test_run_id IS DISTINCT FROM OLD.test_run_id
     OR NEW.seller_email IS DISTINCT FROM OLD.seller_email
     OR NEW.starting_price_cents IS DISTINCT FROM OLD.starting_price_cents
     OR NEW.fee_bps IS DISTINCT FROM OLD.fee_bps THEN
    RAISE EXCEPTION 'auction %: id, test_run_id, seller_email, starting_price_cents and fee_bps are immutable after creation', OLD.id
      USING ERRCODE = 'raise_exception';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (OLD.status = 'open' AND NEW.status = 'closed')
       OR (OLD.status = 'closed' AND NEW.status = 'settled')
     ) THEN
    RAISE EXCEPTION 'auction %: invalid status transition % -> % (allowed: open -> closed, closed -> settled)',
      OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'raise_exception';
  END IF;

  IF OLD.status <> 'open'
     AND (NEW.winning_bid_id IS DISTINCT FROM OLD.winning_bid_id
          OR NEW.gross_cents IS DISTINCT FROM OLD.gross_cents) THEN
    RAISE EXCEPTION 'auction %: winning_bid_id and gross_cents are immutable once the auction leaves open', OLD.id
      USING ERRCODE = 'raise_exception';
  END IF;

  IF OLD.status = 'closed' AND NEW.status = 'settled' THEN
    IF NOT EXISTS (SELECT 1 FROM settlements WHERE auction_id = OLD.id)
       OR NOT EXISTS (SELECT 1 FROM invoices WHERE auction_id = OLD.id) THEN
      RAISE EXCEPTION 'auction %: cannot settle before its settlement and invoice rows exist', OLD.id
        USING ERRCODE = 'raise_exception';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER auctions_state_machine_guard
BEFORE UPDATE ON auctions
FOR EACH ROW EXECUTE FUNCTION guard_auction_update();

-- ---------------------------------------------------------------------------
-- Bids: lock the auction row FOR SHARE before reading its status, so a
-- bid racing a close either lands strictly before the close (auction read
-- as open, close waits) or blocks until the close commits and is then
-- rejected against the closed row. No read-then-hope race.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_bid_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  auction_status text;
BEGIN
  SELECT status INTO auction_status
  FROM auctions
  WHERE id = NEW.auction_id
  FOR SHARE;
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

-- ---------------------------------------------------------------------------
-- Settlements and invoices may only be inserted while the auction is
-- 'closed' (which is also what makes the closed -> settled gate above
-- meaningful: both rows must exist first).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_financial_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  auction_status text;
BEGIN
  IF current_setting('app.allow_privileged_write', true) = 'on' THEN
    RETURN NEW;
  END IF;
  SELECT status INTO auction_status FROM auctions WHERE id = NEW.auction_id;
  IF NOT FOUND THEN
    RETURN NEW; -- let the FK raise the proper error for a missing auction
  END IF;
  IF auction_status <> 'closed' THEN
    RAISE EXCEPTION '% insert requires auction % to be closed (status = %)',
      TG_TABLE_NAME, NEW.auction_id, auction_status
      USING ERRCODE = 'raise_exception';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER settlements_closed_only
BEFORE INSERT ON settlements
FOR EACH ROW EXECUTE FUNCTION guard_financial_insert();

CREATE TRIGGER invoices_closed_only
BEFORE INSERT ON invoices
FOR EACH ROW EXECUTE FUNCTION guard_financial_insert();

-- ---------------------------------------------------------------------------
-- Anchored, case-insensitive synthetic-email boundary. Replaces the loose
-- substring CHECKs from 001 (which accepted e.g. a@example.com.evil.org).
-- ---------------------------------------------------------------------------
ALTER TABLE auctions DROP CONSTRAINT auctions_seller_email_check;
ALTER TABLE auctions
  ADD CONSTRAINT auctions_seller_email_check
  CHECK (seller_email ~* '^[^@[:space:]]+@example\.com$');

ALTER TABLE bids DROP CONSTRAINT bids_bidder_email_check;
ALTER TABLE bids
  ADD CONSTRAINT bids_bidder_email_check
  CHECK (bidder_email ~* '^[^@[:space:]]+@example\.com$');

-- ---------------------------------------------------------------------------
-- TRUNCATE would bypass the row-level append-only/settled triggers, so
-- block it at statement level on the financial tables.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_truncate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.allow_privileged_write', true) = 'on' THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'TRUNCATE on % is blocked: the privileged-write escape hatch is test-only and must be set with SET LOCAL', TG_TABLE_NAME
    USING ERRCODE = 'raise_exception';
END;
$$;

CREATE TRIGGER auctions_no_truncate
BEFORE TRUNCATE ON auctions
FOR EACH STATEMENT EXECUTE FUNCTION guard_truncate();

CREATE TRIGGER settlements_no_truncate
BEFORE TRUNCATE ON settlements
FOR EACH STATEMENT EXECUTE FUNCTION guard_truncate();

CREATE TRIGGER invoices_no_truncate
BEFORE TRUNCATE ON invoices
FOR EACH STATEMENT EXECUTE FUNCTION guard_truncate();
