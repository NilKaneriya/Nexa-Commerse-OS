-- Phase 4: marketing. Campaigns, ad sets, creatives, audiences, approvals, status history, simulated daily metrics, spend limits.
-- Forward-only. A manual rollback script lives in migrations/rollback/005_marketing.down.sql (not run automatically).
-- Composite (workspace_id, id) keys make cross-workspace references impossible at the database level.

CREATE TABLE workspace_marketing_settings (
  workspace_id           uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  max_campaign_daily_aed numeric(12,2) NOT NULL DEFAULT 500   CHECK (max_campaign_daily_aed > 0),
  max_campaign_total_aed numeric(12,2) NOT NULL DEFAULT 10000 CHECK (max_campaign_total_aed > 0),
  max_active_daily_aed   numeric(12,2) NOT NULL DEFAULT 1500  CHECK (max_active_daily_aed > 0),
  alert_threshold_pct    int           NOT NULL DEFAULT 80    CHECK (alert_threshold_pct BETWEEN 10 AND 99),
  updated_by             uuid REFERENCES users(id),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
INSERT INTO workspace_marketing_settings (workspace_id) SELECT id FROM workspaces;

CREATE TABLE audiences (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name         text NOT NULL,
  description  text,
  age_min      int  NOT NULL DEFAULT 18 CHECK (age_min BETWEEN 18 AND 65),
  age_max      int  NOT NULL DEFAULT 65 CHECK (age_max BETWEEN 18 AND 65),
  genders      text[] NOT NULL DEFAULT '{all}',
  locations    text[] NOT NULL DEFAULT '{"All UAE"}',
  interests    text[] NOT NULL DEFAULT '{}',
  rationale    text,
  source       text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','planner')),
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz,
  UNIQUE (workspace_id, id),
  CHECK (age_min <= age_max)
);

CREATE TABLE campaigns (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name                   text NOT NULL,
  description            text,
  objective              text NOT NULL CHECK (objective IN ('sales','leads','traffic','awareness')),
  product_id             uuid NOT NULL,
  status                 text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','active','paused','completed')),
  -- Bumped on every material change (product, objective, budgets, dates, audience, creative content). Approvals are bound to a version.
  version                int  NOT NULL DEFAULT 1,
  daily_budget_aed       numeric(12,2) NOT NULL CHECK (daily_budget_aed > 0),
  total_budget_cap_aed   numeric(12,2) NOT NULL CHECK (total_budget_cap_aed > 0),
  start_date             date NOT NULL,
  end_date               date NOT NULL,
  -- 'mock' means nothing was published anywhere. external_id stays NULL until a real provider is authorised.
  provider               text NOT NULL DEFAULT 'mock',
  external_id            text,
  planner                jsonb,
  authorized_approval_id uuid,
  authorized_version     int,
  created_by             uuid REFERENCES users(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  activated_at           timestamptz,
  completed_at           timestamptz,
  UNIQUE (workspace_id, id),
  CHECK (end_date >= start_date),
  CHECK (daily_budget_aed <= total_budget_cap_aed),
  FOREIGN KEY (workspace_id, product_id) REFERENCES products(workspace_id, id)
);
CREATE INDEX campaigns_ws_status_idx ON campaigns (workspace_id, status, created_at DESC);

CREATE TABLE ad_sets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL,
  campaign_id      uuid NOT NULL,
  audience_id      uuid,
  name             text NOT NULL,
  daily_budget_aed numeric(12,2) NOT NULL CHECK (daily_budget_aed > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES campaigns(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, audience_id) REFERENCES audiences(workspace_id, id)
);
CREATE INDEX ad_sets_campaign_idx ON ad_sets (workspace_id, campaign_id);

CREATE TABLE creatives (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL,
  campaign_id    uuid NOT NULL,
  ad_set_id      uuid,
  name           text NOT NULL,
  headline       text NOT NULL,
  primary_text   text NOT NULL,
  call_to_action text NOT NULL DEFAULT 'SHOP_NOW' CHECK (call_to_action IN ('SHOP_NOW','LEARN_MORE','MESSAGE_US','SIGN_UP')),
  brief          text,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES campaigns(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, ad_set_id) REFERENCES ad_sets(workspace_id, id)
);
CREATE INDEX creatives_campaign_idx ON creatives (workspace_id, campaign_id);

-- One row per approval request. The approval is tied to a campaign version and the budgets that were approved.
CREATE TABLE campaign_approvals (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          uuid NOT NULL,
  campaign_id           uuid NOT NULL,
  campaign_version      int  NOT NULL,
  requested_by          uuid REFERENCES users(id),
  requested_at          timestamptz NOT NULL DEFAULT now(),
  requested_daily_aed   numeric(12,2) NOT NULL,
  requested_cap_aed     numeric(12,2) NOT NULL,
  risk_snapshot         jsonb NOT NULL DEFAULT '[]',
  decision              text NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','approved','rejected','invalidated','consumed')),
  decided_by            uuid REFERENCES users(id),
  decided_at            timestamptz,
  decision_note         text,
  acknowledged_risks    boolean NOT NULL DEFAULT false,
  approved_daily_aed    numeric(12,2),
  approved_cap_aed      numeric(12,2),
  invalidated_reason    text,
  consumed_at           timestamptz,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES campaigns(workspace_id, id) ON DELETE CASCADE
);
-- At most one open (pending or approved, not yet used) approval per campaign: a second authorisation cannot pile up.
CREATE UNIQUE INDEX campaign_one_open_approval ON campaign_approvals (workspace_id, campaign_id) WHERE decision IN ('pending','approved');

CREATE TABLE campaign_status_events (
  id               bigserial PRIMARY KEY,
  workspace_id     uuid NOT NULL,
  campaign_id      uuid NOT NULL,
  from_status      text,
  to_status        text NOT NULL,
  actor_type       text NOT NULL CHECK (actor_type IN ('user','service','system')),
  actor_user_id    uuid REFERENCES users(id),
  reason           text,
  campaign_version int NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES campaigns(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX campaign_status_events_idx ON campaign_status_events (workspace_id, campaign_id, id DESC);

-- source separates simulated numbers from real Meta account data. This phase only ever writes 'simulated'.
CREATE TABLE campaign_daily_metrics (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  campaign_id  uuid NOT NULL,
  metric_date  date NOT NULL,
  spend_aed    numeric(14,2) NOT NULL DEFAULT 0 CHECK (spend_aed >= 0),
  impressions  bigint NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks       bigint NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  conversions  bigint NOT NULL DEFAULT 0 CHECK (conversions >= 0),
  revenue_aed  numeric(14,2) NOT NULL DEFAULT 0 CHECK (revenue_aed >= 0),
  source       text NOT NULL DEFAULT 'simulated' CHECK (source IN ('simulated','live')),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, campaign_id, metric_date, source),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES campaigns(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX campaign_daily_metrics_idx ON campaign_daily_metrics (workspace_id, campaign_id, metric_date DESC);
