-- Phase 5: orders, inventory, fulfilment, returns and refunds, complaints, operational events and summaries.
-- Forward-only. A manual rollback script lives in migrations/rollback/006_orders_operations.down.sql (not run automatically).
-- Composite (workspace_id, id) keys make cross-workspace references impossible at the database level.

-- Notifications can now point at any record (an order, a product, a campaign) so the dashboard can link to it.
ALTER TABLE notifications ADD COLUMN entity_type text, ADD COLUMN entity_id uuid;

CREATE TABLE order_counters (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  next_number  int NOT NULL DEFAULT 1001
);
INSERT INTO order_counters (workspace_id) SELECT id FROM workspaces;

CREATE TABLE orders (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  order_number         text NOT NULL,
  status               text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed','processing','ready_to_ship','shipped','delivered','cancelled','return_requested','returned')),
  -- store_demo = a sample order produced by the DEMO store adapter. Nothing was read from a real store.
  source               text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','store_demo')),
  external_id          text,
  customer_name        text NOT NULL,
  customer_phone       text NOT NULL,
  customer_phone_norm  text NOT NULL,
  customer_email       text,
  delivery_address     text NOT NULL,
  delivery_emirate     text NOT NULL CHECK (delivery_emirate IN ('Dubai','Abu Dhabi','Sharjah','Ajman','Ras Al Khaimah','Fujairah','Umm Al Quwain')),
  lead_id              uuid,
  subtotal_aed         numeric(12,2) NOT NULL CHECK (subtotal_aed >= 0),
  discount_aed         numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount_aed >= 0),
  delivery_charge_aed  numeric(12,2) NOT NULL DEFAULT 0 CHECK (delivery_charge_aed >= 0),
  total_aed            numeric(12,2) NOT NULL CHECK (total_aed >= 0),
  payment_method       text NOT NULL DEFAULT 'cod' CHECK (payment_method IN ('cod','card','bank_transfer','unknown')),
  -- Recorded by a person. No payment service is contacted in this build.
  payment_status       text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','paid','partially_refunded','refunded')),
  payment_note         text,
  notes                text,
  cancel_reason        text,
  idempotency_key      text,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  confirmed_at         timestamptz,
  shipped_at           timestamptz,
  delivered_at         timestamptz,
  cancelled_at         timestamptz,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, order_number),
  -- The database also insists the totals add up, whatever the application does.
  CHECK (total_aed = subtotal_aed - discount_aed + delivery_charge_aed),
  CHECK (discount_aed <= subtotal_aed),
  CHECK (status <> 'cancelled' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id)
);
CREATE UNIQUE INDEX orders_idempotency ON orders (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX orders_external ON orders (workspace_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX orders_status_idx ON orders (workspace_id, status, created_at DESC);

-- Order lines are SNAPSHOTS: the name, description and price at the moment of the order. Later catalogue changes never touch them.
CREATE TABLE order_items (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          uuid NOT NULL,
  order_id              uuid NOT NULL,
  product_id            uuid NOT NULL,
  sku_snapshot          text NOT NULL,
  name_snapshot         text NOT NULL,
  description_snapshot  text,
  unit_price_aed        numeric(12,2) NOT NULL CHECK (unit_price_aed > 0),
  quantity              int NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  line_total_aed        numeric(12,2) NOT NULL,
  position              int NOT NULL DEFAULT 0,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (order_id, product_id),
  CHECK (line_total_aed = unit_price_aed * quantity),
  FOREIGN KEY (workspace_id, order_id) REFERENCES orders(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, product_id) REFERENCES products(workspace_id, id)
);
CREATE INDEX order_items_order_idx ON order_items (workspace_id, order_id);

-- Once an order leaves draft its lines cannot be changed or removed, by anyone, through any route.
CREATE FUNCTION order_items_frozen() RETURNS trigger AS $$
DECLARE parent_status text;
BEGIN
  SELECT status INTO parent_status FROM orders WHERE id = OLD.order_id;
  IF parent_status IS NOT NULL AND parent_status <> 'draft' THEN
    RAISE EXCEPTION 'Order lines cannot be changed after the order leaves draft (status: %)', parent_status USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER order_items_frozen_trg BEFORE UPDATE OR DELETE ON order_items FOR EACH ROW EXECUTE FUNCTION order_items_frozen();

CREATE TABLE shipments (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           uuid NOT NULL,
  order_id               uuid NOT NULL,
  carrier                text NOT NULL DEFAULT 'mock',
  tracking_number        text,
  carrier_ref            text,
  status                 text NOT NULL CHECK (status IN ('packed','in_transit','out_for_delivery','delivered','exception','cancelled')),
  -- simulated = booked with the MOCK carrier only. No real parcel exists.
  delivery_mode          text NOT NULL DEFAULT 'simulated' CHECK (delivery_mode IN ('simulated','live')),
  packed_at              timestamptz,
  packed_by              uuid REFERENCES users(id),
  shipped_at             timestamptz,
  delivered_at           timestamptz,
  expected_delivery_date date,
  exception_kind         text CHECK (exception_kind IN ('failed_attempt','customer_unavailable','address_issue','damaged','delayed','lost')),
  exception_note         text,
  exception_at           timestamptz,
  exception_resolved_at  timestamptz,
  last_event_at          timestamptz NOT NULL DEFAULT now(),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, order_id),
  FOREIGN KEY (workspace_id, order_id) REFERENCES orders(workspace_id, id) ON DELETE CASCADE
);

-- Stock can never go negative and reserved stock can never exceed what is on hand: enforced here, not only in code.
CREATE TABLE inventory_items (
  workspace_id         uuid NOT NULL,
  product_id           uuid NOT NULL,
  on_hand              int NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved             int NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  reorder_level        int NOT NULL DEFAULT 5 CHECK (reorder_level >= 0),
  low_stock_alerted_at timestamptz,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, product_id),
  CHECK (reserved <= on_hand),
  FOREIGN KEY (workspace_id, product_id) REFERENCES products(workspace_id, id) ON DELETE CASCADE
);

-- Every stock change is logged. (kind, ref_id) is unique, so reserving, releasing or shipping the same order line twice is impossible.
CREATE TABLE inventory_movements (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL,
  product_id     uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('receive','adjust','count','reserve','release','ship','return_restock')),
  quantity       int NOT NULL,
  on_hand_after  int NOT NULL,
  reserved_after int NOT NULL,
  order_id       uuid,
  ref_id         uuid NOT NULL,
  reason         text,
  actor_type     text NOT NULL CHECK (actor_type IN ('user','service','system')),
  actor_user_id  uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, kind, ref_id),
  FOREIGN KEY (workspace_id, product_id) REFERENCES products(workspace_id, id)
);
CREATE INDEX inventory_movements_product_idx ON inventory_movements (workspace_id, product_id, created_at DESC);

CREATE TABLE returns (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL,
  order_id          uuid NOT NULL,
  kind              text NOT NULL DEFAULT 'return' CHECK (kind IN ('return','refund')),
  reason_code       text NOT NULL CHECK (reason_code IN ('damaged','wrong_item','not_as_described','changed_mind','late_delivery','other')),
  reason_text       text,
  -- requested -> approved -> refund_simulated -> completed (or rejected / withdrawn). refund_simulated means a MOCK payment provider
  -- accepted the instruction. No real money moved.
  status            text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','rejected','refund_simulated','completed','withdrawn')),
  refund_amount_aed numeric(12,2) NOT NULL CHECK (refund_amount_aed > 0),
  restock           boolean NOT NULL DEFAULT false,
  assigned_to       uuid,
  requested_by      uuid REFERENCES users(id),
  requested_at      timestamptz NOT NULL DEFAULT now(),
  decided_by        uuid REFERENCES users(id),
  decided_at        timestamptz,
  decision_note     text,
  refund_reference  text,
  refund_delivery   text CHECK (refund_delivery IN ('simulated','live')),
  refund_at         timestamptz,
  completed_at      timestamptz,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, order_id) REFERENCES orders(workspace_id, id),
  FOREIGN KEY (workspace_id, assigned_to) REFERENCES memberships(workspace_id, user_id)
);
CREATE INDEX returns_status_idx ON returns (workspace_id, status, requested_at DESC);
-- One open return case per order at a time.
CREATE UNIQUE INDEX returns_one_open_per_order ON returns (workspace_id, order_id) WHERE status IN ('requested','approved','refund_simulated');

CREATE TABLE return_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL,
  return_id     uuid NOT NULL,
  order_item_id uuid NOT NULL,
  quantity      int NOT NULL CHECK (quantity > 0),
  UNIQUE (workspace_id, id),
  UNIQUE (return_id, order_item_id),
  FOREIGN KEY (workspace_id, return_id) REFERENCES returns(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, order_item_id) REFERENCES order_items(workspace_id, id)
);

CREATE TABLE complaints (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  subject       text NOT NULL,
  description   text NOT NULL,
  category      text NOT NULL DEFAULT 'other' CHECK (category IN ('delivery','product','service','billing','other')),
  severity      text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high')),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','resolved','closed')),
  order_id      uuid,
  lead_id       uuid,
  assigned_to   uuid,
  resolution    text,
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  UNIQUE (workspace_id, id),
  CHECK (status NOT IN ('resolved','closed') OR resolution IS NOT NULL),
  FOREIGN KEY (workspace_id, order_id) REFERENCES orders(workspace_id, id),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id),
  FOREIGN KEY (workspace_id, assigned_to) REFERENCES memberships(workspace_id, user_id)
);
CREATE INDEX complaints_status_idx ON complaints (workspace_id, status, created_at DESC);

-- One timeline for orders, shipments, returns, complaints and inventory: who did what, and when.
CREATE TABLE ops_events (
  id            bigserial PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  entity_type   text NOT NULL CHECK (entity_type IN ('order','shipment','return','complaint','inventory')),
  entity_id     uuid NOT NULL,
  event         text NOT NULL,
  from_status   text,
  to_status     text,
  actor_type    text NOT NULL CHECK (actor_type IN ('user','service','system')),
  actor_user_id uuid REFERENCES users(id),
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_events_entity_idx ON ops_events (workspace_id, entity_type, entity_id, id DESC);

CREATE TABLE daily_summaries (
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  summary_date  date NOT NULL,
  payload       jsonb NOT NULL,
  generated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, summary_date)
);
