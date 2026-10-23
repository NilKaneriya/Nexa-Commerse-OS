-- Phase 2 slice: suppliers, products, quotes, evidence, score snapshots.
-- Composite (workspace_id, id) keys make cross-workspace references impossible at the DB level.

CREATE TABLE suppliers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name             text NOT NULL,
  country          text NOT NULL,
  contact          text,
  notes            text,
  reliability_note text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);

CREATE TABLE products (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sku                 text NOT NULL,
  name                text NOT NULL,
  category            text,
  description         text,
  selling_price_aed   numeric(12,2) NOT NULL CHECK (selling_price_aed > 0),
  status              text NOT NULL DEFAULT 'idea' CHECK (status IN ('idea','researching','approved','rejected','active')),
  competition_level   numeric(4,3) CHECK (competition_level BETWEEN 0 AND 1),
  competition_quality text NOT NULL DEFAULT 'assumption' CHECK (competition_quality IN ('verified','estimate','assumption')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, sku),
  UNIQUE (workspace_id, id)
);

CREATE TABLE supplier_quotes (
  id                            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                  uuid NOT NULL,
  product_id                    uuid NOT NULL,
  supplier_id                   uuid NOT NULL,
  unit_price                    numeric(14,4) NOT NULL CHECK (unit_price >= 0),
  currency                      text NOT NULL,
  fx_to_aed                     numeric(14,6) NOT NULL CHECK (fx_to_aed > 0),
  moq                           int NOT NULL DEFAULT 1 CHECK (moq > 0),
  lead_time_days                int CHECK (lead_time_days >= 0),
  intl_shipping_per_unit_aed    numeric(12,4) NOT NULL DEFAULT 0,
  duty_rate                     numeric(5,4) NOT NULL DEFAULT 0.05 CHECK (duty_rate BETWEEN 0 AND 1),
  clearance_handling_per_unit_aed numeric(12,4) NOT NULL DEFAULT 0,
  quality                       text NOT NULL DEFAULT 'estimate' CHECK (quality IN ('verified','estimate','assumption')),
  quoted_at                     date NOT NULL DEFAULT current_date,
  notes                         text,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, product_id)  REFERENCES products(workspace_id, id)  ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, supplier_id) REFERENCES suppliers(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX supplier_quotes_product_idx ON supplier_quotes (workspace_id, product_id);

CREATE TABLE product_evidence (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL,
  product_id    uuid NOT NULL,
  kind          text NOT NULL,
  label         text NOT NULL,
  strength      numeric(4,3) NOT NULL CHECK (strength BETWEEN 0 AND 1),
  quality       text NOT NULL CHECK (quality IN ('verified','estimate','assumption')),
  source        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, product_id) REFERENCES products(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX product_evidence_product_idx ON product_evidence (workspace_id, product_id);

CREATE TABLE product_scores (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL,
  product_id    uuid NOT NULL,
  total         numeric(5,1) NOT NULL,
  confidence    numeric(4,2) NOT NULL,
  band          text NOT NULL,
  breakdown     jsonb NOT NULL,
  assumptions   jsonb NOT NULL,
  computed_by   text NOT NULL,
  computed_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, product_id) REFERENCES products(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX product_scores_product_idx ON product_scores (workspace_id, product_id, computed_at DESC);
