# Architecture

## Principles

- The **API is the source of truth** for authorization, validation, business rules and sensitive operations. n8n orchestrates; it does not hold core logic.
- **Every business row belongs to a workspace.** Isolation is enforced three ways: route-level membership checks, `workspace_id` in every query, and composite foreign keys in PostgreSQL.
- Calculations and scoring are **pure, deterministic functions** in `packages/shared`, tested against hand-calculated values. No AI is needed to produce them.
- Every integration sits behind an **adapter interface** and is `mock` until credentials exist. Mock data is labelled in the UI.

## Components

```
Browser (React) --> Fastify API --> PostgreSQL
                       |  ^
          webhook      v  |  per-run token callback
                      n8n (internal only)
```

| Layer | Location | Responsibility |
|---|---|---|
| UI | `apps/web` | Pages, loading/empty/error states, demo-mode labels. No business rules |
| Routes | `apps/api/src/routes` | Parse and validate with Zod, check permission, call services |
| Services | `apps/api/src/services` | Business operations, transactions of intent, audit events |
| Adapters | `apps/api/src/adapters` | `WorkflowEngine` (n8n). Future: messaging, ads, store, shipping |
| DB | `apps/api/src/db`, `apps/api/migrations` | Pool, plain-SQL migrations, seed |
| Contracts | `packages/shared` | Zod schemas, cost calculation, scoring |
| Automation | `automation/n8n/workflows` | Version-controlled workflow JSON |

## Authentication and authorization

- Email and password (scrypt hashes). Login returns a 12-hour signed JWT carrying only the user id.
- Failed-login throttling: 5 failures per email and IP per 15 minutes (in memory; move to shared storage when running more than one API process).
- Every workspace route (`/api/w/:workspaceId/...`) re-checks membership and `is_active` in the database, so removing a member takes effect immediately.
- Non-members get **404**, identical to a missing workspace, so workspace ids cannot be probed.
- Roles: `viewer` (read), `operator` (write), `admin` and `owner` (workflows, audit log).
- Service callbacks use an HMAC token bound to one run and one workspace. No standing secret is stored in n8n.

## Database (Phase 1 and 2)

```
workspaces 1--* memberships *--1 users
workspaces 1--* audit_events, integration_status, workflow_runs
workspaces 1--* suppliers, products
products   1--* supplier_quotes *--1 suppliers      (composite FKs on workspace_id)
products   1--* product_evidence, product_scores
```

- `supplier_quotes`, `product_evidence` and `product_scores` reference `(workspace_id, product_id)`; quotes also reference `(workspace_id, supplier_id)`. A row cannot point at another workspace's product or supplier even if application code has a bug. A test proves it.
- `workflow_runs` has `UNIQUE (workspace_id, workflow_key, idempotency_key)` which makes triggers idempotent.
- Every data point that influences a score carries a quality tag: `verified`, `estimate` or `assumption`.

## Cost and scoring model

All AED, per unit. Formulas are documented at the top of `packages/shared/src/calc.ts`.

```
landed        = (unit price x FX + intl shipping) x (1 + duty) + clearance
net revenue   = selling price incl. VAT / (1 + VAT)
gross profit  = net revenue - landed - payment fees - packaging - last-mile delivery
expected      = (1 - return rate) x gross profit - return rate x (delivery + return shipping + packaging)
break-even CPA= max(expected, 0)
estimated CPA = cost per click / conversion rate            (assumption until real ad data exists)
```

Score (0 to 100, ranks candidates for review; it does not predict sales): margin 25, ad-cost headroom 25, demand evidence 25, supplier readiness 10, competition 15. Each factor reports its points, an explanation and a data-quality tag. **Confidence** is the weighted share of inputs that are verified. Products with no evidence or no quote are `insufficient_data`.

Import VAT is not added to landed cost because it is normally recoverable for a VAT-registered business. Confirm with your accountant.

## Archiving, duplicates and imports (Phase 2)

- `products.archived_at` and `suppliers.archived_at` implement soft archiving. Nothing is deleted. Lists, the overview and scoring read only active rows; archived rows are read-only and restorable.
- `supplier_quotes` has a unique index on `(workspace_id, product_id, supplier_id, currency, unit_price, moq, quoted_at)`. The API turns the violation into a 409 with a plain message.
- CSV import (`apps/api/src/services/products.ts`, `importQuotesCsv`) validates every row before writing and writes all rows in one transaction or none. SKUs and supplier names resolve only within the signed-in workspace, so another client's data cannot be referenced.
- Partial updates are built field by field from only the keys supplied, never from schema defaults.

## Leads, CRM and inbox (Phase 3)

```
workspaces 1--* leads 1--* lead_notes, lead_tasks (follow-ups)
leads 1--* conversations 1--* messages
conversations 1--* reply_drafts
memberships 1--* notifications (reminders)
```

- **Isolation at the database level:** every child table references `(workspace_id, parent_id)`, and any "assigned to" or "recipient" column references `memberships(workspace_id, user_id)`. A lead cannot be assigned to someone outside its workspace, and a message cannot point at another workspace's conversation, even if application code is wrong. Tests prove each case.
- **Duplicate detection** normalises phone numbers (UAE formats and international prefixes become `+9715…`) and lower-cases emails, then checks the workspace. Two partial unique indexes (`workspace_id, phone_norm` and `workspace_id, email_norm`) enforce it in PostgreSQL, so simultaneous submissions produce one lead and a clean 409.
- **Consent** is a field on the lead (`unknown`, `requested`, `granted`, `withdrawn`) with a timestamp and an audit event on every change. Sending rule (`sendGuard`): opted-out customers are never messaged; without consent only a reply within 24 hours of the customer's last message is allowed.
- **Follow-ups** are tasks with a due time. `reminder_sent_at` plus a unique `dedupe_key` (task and due time) make reminders idempotent; rescheduling earns a new reminder.
- **Audit trail:** lead and conversation events are written to `audit_events` with entity type and id and shown as history on each screen.

### Messaging and reply drafts

| Piece | File | Notes |
|---|---|---|
| `MessagingChannel` | `adapters/messagingChannel.ts` | Interface: `send`, `verifyWebhook`, `parseInbound` |
| `MockChannel` | same | Demo mode. In-memory outbox only; results are labelled `simulated` |
| `WhatsAppBusinessChannel` | same | Future adapter for the official Cloud API. Contains webhook signature verification and payload parsing (pure functions, tested). **`send` always throws.** Real sending is a Phase 6 decision |
| `ChannelRegistry` | same | Returns the mock unless a workspace's integration is marked `live`, in which case the refusing adapter is used, so nothing is ever silently faked or sent |
| `ReplyDraftProvider` | `adapters/replyDraft.ts` | Interface. `MockGroundedDraftProvider` is deterministic and needs no AI service |

Grounding is enforced structurally and by tests:

1. The provider receives only catalogue facts (name, SKU, category, description, selling price incl. VAT, status). Archived and rejected products are excluded. It is never given costs, margins, suppliers or scores.
2. Every product name and price in a draft is recorded in `grounding` with its database field.
3. Topics with no data (stock, delivery, discounts, warranty, refunds, payment methods, orders, unreadable scripts) produce a holding reply and set the conversation to "needs a person".
4. A draft is a proposal. Approval is a separate action by a person. At approval the API re-checks that prices have not changed since the draft (otherwise 409 `stale_draft`), that the final text contains no AED amount that is not a current catalogue price and no foreign-currency amount (422 `ungrounded_price`; only an admin or owner can override, and it is audited), and the consent rule. The draft is claimed atomically so a double click sends once.

## Marketing and ad campaigns (Phase 4)

```
workspaces 1--* audiences, workspace_marketing_settings (spend limits)
products   1--* campaigns 1--* ad_sets (--> audiences), creatives
campaigns  1--* campaign_approvals, campaign_status_events, campaign_daily_metrics
```

**Lifecycle:** Draft, Pending approval, Approved, Active (simulated), Paused, Completed (`ALLOWED_TRANSITIONS` in `packages/shared/src/marketing.ts`). Rejection returns a campaign to Draft.

**Nothing is copied from the catalogue.** A campaign stores only a product id. Selling price, margin and break-even CPA are read from `products`, supplier quotes and the existing `computeEconomics` every time. A test checks that the `campaigns` table has no price or CPA columns and that a price change shows up immediately.

**Change control (server-side, one transaction, row-locked):**
- `campaigns.version` rises on every *material* change: product, objective, budgets, dates, an ad set's budget or audience, an audience's targeting, any creative text, button or ad set, adding or archiving a creative. Renaming a campaign or creative, editing its description or an internal brief is not material.
- A material change withdraws the open approval (`decision = invalidated`, with the reason), and sends a pending, approved or paused campaign back to draft. An ACTIVE campaign cannot be changed at all: pause it first (409 `campaign_active`).
- An approval row records requester, approver, time, approved daily budget and cap, the campaign version and whether risks were acknowledged. A partial unique index allows only one open (pending or approved) approval per campaign.

**Spend safeguards:**
- Approve, reject, activate, resume, complete and changing the limits need an admin or owner. Anyone else gets 403 and an audit event (`campaign.unauthorized_attempt`). Pausing needs only operator rights because it reduces spend.
- Limits per workspace (`workspace_marketing_settings`): maximum daily budget per campaign, maximum total cap per campaign, maximum daily budget across all active campaigns, and the alert threshold. Over-limit requests are refused with 422 `budget_limit` and audited (`campaign.budget_rejected`).
- Activation consumes the approval inside a row lock (`approved` -> `active`, approval `approved` -> `consumed`). A second or simultaneous activation gets 409 and is audited; the provider is called once. If the provider fails, nothing changes and the approval is still usable. Before activating, ad copy is re-checked against today's catalogue price, so a stale price withdraws the approval instead of running.
- The simulated spend can never exceed the approved cap: `planDayRows` scales each day down to the remaining cap, the refresh pauses the campaign when the cap is reached, and resuming past the cap is refused.

**Claims.** `analyzeClaims` (shared) blocks submission when ad copy contains an AED price that is not the current catalogue price, foreign currency, discounts, delivery or guarantee claims, superlatives, scarcity or stock claims, health claims or certifications, unless that exact wording is in the product's own catalogue entry. Unverified feature words only warn. The planner runs its own output through the same analyzer and drops any variant that fails.

**Providers (`adapters/`):**

| Piece | Notes |
|---|---|
| `MarketingProvider` | Interface: activate, pause, resume, complete. Takes an idempotency key |
| `MockMarketingProvider` | Demo mode. Records calls in memory only. Results are `simulated`. Campaign ids are `mock-campaign-...` |
| `MetaMarketingProvider` | Future Meta Marketing API adapter. **Fails closed**: with missing credentials it refuses (`not_configured`, naming the missing settings but never values); with all credentials it still refuses (`not_enabled`). No code path returns a live success. `toJSON`/`toString` hide credentials |
| `MarketingProviderRegistry` | Mock unless the workspace's `meta_ads` integration is `live`, then the refusing adapter |
| `CampaignPlannerProvider` / `MockCampaignPlanner` | Deterministic, rule-based, declares `isLanguageModel: false`. Proposes copy, briefs, audience, budget, risks, assumptions and missing information |

`src/redact.ts` removes credentials from strings and objects. Pino redacts the Authorization header, run tokens and the scheduler key.

**Metrics:** `campaign_daily_metrics.source` is `simulated` or `live`. Only `simulated` is ever written, and every query, report and total reads `source = 'simulated'` only, so a live row could never be added into simulated totals. Numbers come from `simulateDailyMetrics`: deterministic from the campaign id and date (never above the daily budget), and today's row grows through the day (`GREATEST` on upsert, so repeats and out-of-order refreshes cannot lower it).

**Migrations:** `005_marketing.sql` is forward-only. `migrations/rollback/005_marketing.down.sql` is a manual, tested rollback (a test applies it, checks earlier phases are untouched, and re-applies 005).

## Orders and operations (Phase 5)

```
workspaces 1--* order_counters, inventory_items (per product), daily_summaries, ops_events, complaints
leads      1--* orders (optional link)        products 1--* order_items, inventory_items, inventory_movements
orders     1--* order_items (snapshots)       orders 1--1 shipments        orders 1--* returns 1--* return_items
```

All new tables use composite `(workspace_id, id)` keys, so a row cannot point at another workspace even if application code is wrong. Return owners and complaint owners reference `memberships`, so only workspace members can be assigned.

**Order lifecycle** (`ORDER_TRANSITIONS` in `packages/shared/src/orders.ts`): Draft to Confirmed to Processing to Ready to ship to Shipped to Delivered; Cancelled is possible until the order is packed. Return/refund requested and Returned are reachable only through the returns workflow. A transition is one transaction under a row lock on the order. A repeat of a transition that already happened returns 200 `unchanged`; an impossible one returns 409 `invalid_transition`. Every change writes `ops_events` (the history on the page) and `audit_events`.

**Totals and snapshots.** `computeOrderTotals` works in whole fils, so AED amounts never drift. The server prices every line from `products`; the request cannot contain a price. `order_items` stores sku, name, description, unit price, quantity and line total as they were at order time. A database trigger rejects any UPDATE or DELETE of a line once the parent order is not a draft, and CHECK constraints make the database refuse totals that do not add up (`total = subtotal - discount + delivery`, `line total = price x quantity`). Cost and margin never enter the order tables, and the customer view (`GET /orders/:id/customer-view`) is built from an allow-list.

**Inventory.** `inventory_items(on_hand, reserved, reorder_level)` with `CHECK (on_hand >= 0 AND reserved >= 0 AND reserved <= on_hand)`: the database refuses negative stock whatever the code does. Reserve is a single `UPDATE ... WHERE on_hand - reserved >= quantity`; the row lock makes concurrent orders queue. Lines are processed in product-id order (no deadlocks) and inside the order's transaction, so a shortage on any line rolls back every earlier reservation. `inventory_movements` records each change with `UNIQUE (workspace_id, kind, ref_id)` where `ref_id` is the order line (or return line): reserving, releasing or shipping a line a second time is impossible. Confirm reserves, cancel releases what is still reserved, ship deducts on hand and reserved together, an approved return can put goods back. Marketing now reads real available stock (`availableStock`), so the planner warns about out-of-stock and low-stock products.

**Shipments.** One per order, created when the order is packed. Shipping calls the `CarrierProvider` with the fixed idempotency key `ship-<orderId>` before anything is written; if the call fails the transaction rolls back and the order stays Ready to ship. If a later step fails after a booking, a retry gets the same booking back, not a second one. `delivery_mode` is `simulated` for the mock carrier, and the UI and API say so everywhere.

**Returns and refunds.** `returns` states: requested, approved, rejected, refund_simulated, completed, withdrawn (one open return per order, enforced by a partial unique index). Each decision is one atomic claim (`UPDATE ... WHERE status = <expected>`), so approving and rejecting at the same moment cannot both win. Approve, reject, refund and complete need admin or owner; a refused attempt is audited (`return.denied`). A refund requires an approved return and an order recorded as paid, is capped at the order total less earlier refunds, and calls the `PaymentProvider` at most once (row lock plus fixed key `refund-<returnId>`). A provider failure leaves the return approved with nothing recorded. The word SIMULATED is part of the stage text the API returns.

**Providers (`adapters/opsProviders.ts`):**

| Piece | Notes |
|---|---|
| `CarrierProvider`, `PaymentProvider`, `StoreProvider` | Interfaces. Idempotency keys on bookings and refunds |
| `MockCarrier`, `MockPayment`, `MockStore` | Demo mode. Record calls in memory only. Results are `simulated`. The store mock returns two fixed sample orders |
| `LiveCarrier`, `LivePayment`, `LiveStore` | Future adapters. **Fail closed**: missing credentials gives `not_configured` (names only), present credentials still give `not_enabled`. No code path returns a live success. `toJSON` hides credentials |
| `OpsProviderRegistry` | Mock unless the workspace integration (`shipping`, `payment`, `store`) is `live`; then the refusing adapter, never a mock fallback. Provider errors reach the client as 502 |

**Operations automation (`services/operations.ts`).** `findCandidates` lists what needs announcing (thresholds are exported and shown in the UI). `runOpsAlerts` handles every candidate in its own transaction and inserts notifications with a unique `(user, kind, dedupe_key)`, so a repeated or overlapping run creates nothing twice; low stock also uses `inventory_items.low_stock_alerted_at`, which clears when stock recovers. A failed alert fails the run (visible in the Automation centre and as an n8n `error`), the others still go out, and a retry in the same slot re-opens the same run. The daily summary upserts one `daily_summaries` row per Dubai date.

**Migrations:** `006_orders_operations.sql` is forward-only (it also adds `entity_type` and `entity_id` to `notifications` so alerts link to the record). `migrations/rollback/006_orders_operations.down.sql` is a manual, tested rollback.

## Front end structure and the redesign

```
apps/web/src
  styles/tokens.css        design tokens: colour, type, spacing, radii, shadows, focus ring, motion timing
  styles.css               older component rules, re-pointed at the tokens
  styles/components.css    shared look: cards, buttons, tables, pills, tags, KPIs, workflow, dialogs, toasts, chart, calendar
  styles/shell.css         sidebar, top bar, breadcrumbs, menus, sign-in, narrow-screen drawer
  styles/motion.css        all keyframes and the prefers-reduced-motion switch-off
  components/              Icon (inline SVG), nav (the navigation map and breadcrumbs), AppShell, PageHeader/Kpi/SourceTag/StatusPill/BarChart
                           (Primitives), Workflow (stepper and next actions), Dialog (Dialog, Drawer, confirmation), Feedback (EmptyState,
                           ErrorPanel, skeletons, toasts), useSort, productNext
  pages/                   one file per screen
```

- **One navigation map** (`components/nav.ts`) drives the sidebar, the active highlight and the breadcrumbs, so a page is added in one place. Routes were not renamed.
- **State from the server.** `GET /workflow` and `GET /products/:id/workflow` return the six stages and the prioritised next actions; the rules live in `packages/shared/src/workflow.ts` (pure, unit-tested) and the SQL that feeds them in `services/workflowStatus.ts`. `GET /integrations` (+ `POST /integrations/:provider/test`, admin) reports provider health from the real n8n probe and the configuration, never secret values. `GET /quotes` and `GET /sales/report` use the same shared cost functions as the product page, so figures agree everywhere. `GET /products` now also returns supplier status, economics and evidence freshness.
- **Honesty rules enforced in code, not copy:** a supplier is *verified* only when a person marked the quotation verified; a quote without shipping can never be "lowest"; the content stage can never complete (no keyword or social source); the sales stage can never complete (no attribution); demo orders (source `store_demo` or a name containing "(demo)") are excluded from real sales; only n8n can be `connected`.
- **Accessibility:** modal dialogs trap focus, make the page behind them inert, close on Escape and return focus; closing overlays never intercept clicks; focused and scrolled-to controls stay clear of the sticky top bar; sort headers expose `aria-sort`; the chart has a text label; a skip link and focus-to-content on navigation; `prefers-reduced-motion` sets every animation and transition to near zero.
- **Animation budget:** only `transform` and `opacity`, 120 to 260 ms, no library. Page change fades and rises 6 px; the sidebar group and width transitions are CSS; the active indicator scales in; dialogs, drawers and toasts fade and slide; bars grow once on load; skeletons shimmer. Nothing animates a progress value that is not real (the research job status is polled from the real run and only changes when the run does).

## Workflow design

Small, independent workflows. The first, `product-rescore`: dashboard or schedule, then API creates a run, n8n webhook receives it, n8n calls back the API, API rescoring runs and stores snapshots, run marked succeeded. On error n8n reports the failure and the run is marked failed with a safe message. Retrying with the same idempotency key retries the same run.

The `campaign-metrics` workflow runs hourly (at :05). It opens a run only for workspaces with an active campaign (key = Dubai hour), refreshes simulated metrics, raises budget alerts, pauses a campaign that reaches its cap, and completes campaigns past their end date. One campaign failing marks the run failed, the others are refreshed, and a retry in the same hour re-opens the run.

The `ops-alerts` workflow (every 30 minutes) and `ops-daily-summary` workflow (18:00 Dubai, retried hourly until 22:00) follow the same pattern: schedule, start endpoint with the scheduler key, one run per workspace (keys `ops-alerts-<30-minute slot>` and `daily-summary-<date>`), a per-run callback with an HMAC token, a failed run ends the n8n execution in `error`. Alerts open a run only when something new needs announcing.

The second workflow, the daily schedule, asks the API to open the day's runs (one per workspace, idempotent by Dubai date) and then drives the same rescoring callback per run. A product that fails to score is isolated: the others keep their new scores and the run is marked `failed` so it is visible and retryable. Missing quotes are expected and counted as skipped, not failed.

## Deliberate Phase 1 limits

- Embedded PostgreSQL is for development. Production needs managed or Docker PostgreSQL with backups (Phase 6).
- The API runs through `tsx`; a compiled build and process manager arrive in Phase 6.
- Member invitation and profile editing are not built; the settings page is read-only and says so.
- Draft generation is rule-based (keywords and catalogue matching). It is safe but narrow. A real language model can replace `MockGroundedDraftProvider` behind the same interface, keeping the same grounding checks at approval time.
