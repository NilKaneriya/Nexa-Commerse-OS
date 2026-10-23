-- Phase 2 completion: soft archiving (no data is ever deleted) and duplicate-quote protection.
ALTER TABLE products  ADD COLUMN archived_at timestamptz;
ALTER TABLE suppliers ADD COLUMN archived_at timestamptz;

-- A quote is a duplicate when the same supplier quotes the same product, price, currency, MOQ and date.
CREATE UNIQUE INDEX supplier_quotes_no_duplicates
  ON supplier_quotes (workspace_id, product_id, supplier_id, currency, unit_price, moq, quoted_at);

CREATE INDEX products_active_idx ON products (workspace_id) WHERE archived_at IS NULL;
