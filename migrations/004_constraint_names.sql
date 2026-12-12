-- 004_constraint_names.sql — give the auto-generated CHECK constraint names
-- from 001 descriptive names, so API error mapping (Phase 2) and test
-- assertions can reference stable, meaningful constraint names.
-- Names verified against pg_constraint before the rename:
--   auctions_check     CHECK (status = 'open' OR (winning_bid_id IS NOT NULL AND gross_cents IS NOT NULL))
--   settlements_check  CHECK (gross_cents = commission_cents + seller_settlement_cents)
--   invoices_check     CHECK (invoice_total_cents = gross_cents)
--   invoices_check1    CHECK (gross_cents = commission_cents + seller_net_cents)

ALTER TABLE auctions
  RENAME CONSTRAINT auctions_check TO auctions_non_open_requires_winner_check;

ALTER TABLE settlements
  RENAME CONSTRAINT settlements_check TO settlements_conservation_check;

ALTER TABLE invoices
  RENAME CONSTRAINT invoices_check TO invoices_total_equals_gross_check;

ALTER TABLE invoices
  RENAME CONSTRAINT invoices_check1 TO invoices_breakdown_check;
