-- Phase 3: leads, notes, tasks and follow-ups, notifications, conversations, messages, reply drafts.
-- Composite (workspace_id, id) keys and memberships keys make cross-workspace references impossible at the DB level.

CREATE TABLE leads (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name                text NOT NULL,
  phone               text,
  phone_norm          text,
  email               text,
  email_norm          text,
  source              text NOT NULL CHECK (source IN ('manual','website_form','whatsapp','instagram','meta_lead_ad','referral','event','import','other')),
  source_detail       text,
  consent_status      text NOT NULL DEFAULT 'unknown' CHECK (consent_status IN ('unknown','requested','granted','withdrawn')),
  consent_note        text,
  consent_updated_at  timestamptz,
  stage               text NOT NULL DEFAULT 'new' CHECK (stage IN ('new','contacted','qualified','proposal','won','lost')),
  lost_reason         text,
  stage_changed_at    timestamptz NOT NULL DEFAULT now(),
  assigned_to         uuid,
  product_interest_id uuid,
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  CHECK (phone_norm IS NOT NULL OR email_norm IS NOT NULL),
  CHECK (stage <> 'lost' OR lost_reason IS NOT NULL),
  FOREIGN KEY (workspace_id, assigned_to) REFERENCES memberships(workspace_id, user_id),
  FOREIGN KEY (workspace_id, product_interest_id) REFERENCES products(workspace_id, id)
);
-- Duplicate detection is enforced by the database as well as the API: one lead per phone and per email per workspace.
CREATE UNIQUE INDEX leads_phone_unique ON leads (workspace_id, phone_norm) WHERE phone_norm IS NOT NULL;
CREATE UNIQUE INDEX leads_email_unique ON leads (workspace_id, email_norm) WHERE email_norm IS NOT NULL;
CREATE INDEX leads_stage_idx ON leads (workspace_id, stage, created_at DESC);

CREATE TABLE lead_notes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL,
  lead_id        uuid NOT NULL,
  author_user_id uuid REFERENCES users(id),
  body           text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX lead_notes_lead_idx ON lead_notes (workspace_id, lead_id, created_at DESC);

-- A follow-up is a task with a due date. reminder_sent_at makes reminders idempotent.
CREATE TABLE lead_tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL,
  lead_id          uuid NOT NULL,
  title            text NOT NULL,
  kind             text NOT NULL DEFAULT 'follow_up' CHECK (kind IN ('task','follow_up')),
  due_at           timestamptz,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  assigned_to      uuid,
  created_by       uuid REFERENCES users(id),
  completed_at     timestamptz,
  reminder_sent_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  CHECK (kind <> 'follow_up' OR due_at IS NOT NULL),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, assigned_to) REFERENCES memberships(workspace_id, user_id)
);
CREATE INDEX lead_tasks_due_idx ON lead_tasks (workspace_id, status, due_at);
CREATE INDEX lead_tasks_lead_idx ON lead_tasks (workspace_id, lead_id);

-- In-app reminders for team members. Real delivery channels (email, chat) are a later decision.
CREATE TABLE notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  user_id      uuid NOT NULL,
  kind         text NOT NULL,
  title        text NOT NULL,
  body         text,
  lead_id      uuid,
  task_id      uuid,
  -- Makes a reminder idempotent: the same task at the same due time is only ever reminded once per person.
  -- Rescheduling a follow-up changes the due time, so it earns a fresh reminder.
  dedupe_key   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  read_at      timestamptz,
  FOREIGN KEY (workspace_id, user_id) REFERENCES memberships(workspace_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, task_id) REFERENCES lead_tasks(workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX notifications_dedupe ON notifications (user_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX notifications_user_idx ON notifications (workspace_id, user_id, created_at DESC);

CREATE TABLE conversations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  lead_id          uuid,
  channel          text NOT NULL CHECK (channel IN ('whatsapp','instagram','web_chat')),
  provider         text NOT NULL DEFAULT 'mock',
  customer_name    text NOT NULL,
  customer_handle  text NOT NULL,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','needs_human','closed')),
  handler          text NOT NULL DEFAULT 'assistant' CHECK (handler IN ('assistant','human')),
  handoff_reason   text,
  handoff_at       timestamptz,
  assigned_to      uuid,
  last_message_at  timestamptz NOT NULL DEFAULT now(),
  last_inbound_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, channel, customer_handle),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id),
  FOREIGN KEY (workspace_id, assigned_to) REFERENCES memberships(workspace_id, user_id)
);
CREATE INDEX conversations_recent_idx ON conversations (workspace_id, last_message_at DESC);

CREATE TABLE messages (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL,
  conversation_id     uuid NOT NULL,
  direction           text NOT NULL CHECK (direction IN ('inbound','outbound')),
  sender_type         text NOT NULL CHECK (sender_type IN ('customer','team','system')),
  sender_user_id      uuid REFERENCES users(id),
  body                text NOT NULL,
  -- simulated = accepted by the MOCK channel only; nothing reached a real customer.
  delivery            text NOT NULL CHECK (delivery IN ('received','simulated','sent','failed')),
  provider_message_id text,
  draft_id            uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX messages_conv_idx ON messages (workspace_id, conversation_id, created_at);
-- A provider that redelivers a webhook cannot create the same inbound message twice.
CREATE UNIQUE INDEX messages_provider_id_unique ON messages (workspace_id, conversation_id, provider_message_id) WHERE provider_message_id IS NOT NULL;

CREATE TABLE reply_drafts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL,
  conversation_id uuid NOT NULL,
  body            text NOT NULL,
  original_body   text NOT NULL,
  provider        text NOT NULL,
  intent          text NOT NULL,
  grounding       jsonb NOT NULL DEFAULT '[]',
  flags           jsonb NOT NULL DEFAULT '[]',
  requires_human  boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','sent','rejected','superseded')),
  edited          boolean NOT NULL DEFAULT false,
  created_by      uuid REFERENCES users(id),
  decided_by      uuid REFERENCES users(id),
  decided_at      timestamptz,
  message_id      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE
);
-- Only one draft waits for approval per conversation.
CREATE UNIQUE INDEX one_pending_draft ON reply_drafts (workspace_id, conversation_id) WHERE status = 'pending_approval';
