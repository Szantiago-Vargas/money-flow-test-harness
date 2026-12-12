-- 002_auctions_open_winner_check.sql — reverse winner-integrity CHECK.
--
-- Migration 001 already requires a non-open auction to carry its winner:
--   CHECK (status = 'open' OR (winning_bid_id IS NOT NULL AND gross_cents IS NOT NULL))
-- This migration adds the reverse direction: an OPEN auction must carry
-- neither a winning bid nor a gross amount. The winner/gross pair may only
-- appear together with the transition to closed/settled.

ALTER TABLE auctions
  ADD CONSTRAINT auctions_open_no_winner_check
  CHECK (status <> 'open' OR (winning_bid_id IS NULL AND gross_cents IS NULL));
