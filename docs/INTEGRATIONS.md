# Integrations: current state and what is needed to go live

Every provider is **mock** until credentials and permissions exist. The `integration_status` table records the mode per workspace and the UI shows **DEMO MODE** for anything mocked. Nothing here is a live integration unless its mode is `live`.

| Provider | Mode today | Needed to go live | Phase |
|---|---|---|---|
| n8n | live (local, internal only) | Private-network deployment, see LICENSING.md | 1 |
| AI provider | mock (deterministic scoring, no AI API) | An API key and a budget decision. Not required for the demo | 3 |
| WhatsApp | mock (inbox and adapter built; messages are simulated) | See the checklist below. No WhatsApp Web scraping or unofficial automation will be built | 3 (done in demo mode), 6 (live) |
| Meta Ads | mock (campaign management, approvals and simulated metrics are built; nothing is published) | See the checklist below. Spend only with explicit per-campaign approval | 4 (done in demo mode), 6 (live) |
| Store (Shopify/WooCommerce) | mock (interface and demo import built; two fixed SAMPLE orders) | See the store checklist below | 5 (done in demo mode), 6 (live) |
| Shipping | mock (interface, packing, tracking and exceptions built; the carrier is a demo) | See the carrier checklist below | 5 (done in demo mode), 6 (live) |
| Payment (refunds) | mock (refunds are labelled SIMULATED; payment is recorded by a person) | See the payment checklist below | 5 (done in demo mode), 6 (live) |

## Secrets

Secrets go in `.env` (never committed) or a secret store in production. `.env.example` lists the variable names only. Provider credentials will be added per workspace with encrypted storage in Phase 6.

## n8n to API contract (Phase 1)

1. The dashboard calls `POST /api/w/:workspaceId/automation/workflows/:key/run` with an `Idempotency-Key` header (admin role).
2. The API records a `workflow_runs` row, then calls the n8n production webhook with `{ runId, workspaceId, apiBaseUrl, runToken }`.
3. `runToken` is an HMAC bound to that run and workspace. For manual runs n8n holds no standing secret; it uses the token to call `POST /api/service/runs/:runId/product-rescore` (or `/fail`).
4. Callbacks are idempotent: finishing a finished run returns the stored result and never rescoring twice.
5. Runs that never hear back are marked failed after 5 minutes so they can be retried with the same key.

## n8n schedule contract (Phase 2)

1. n8n fires the daily trigger at 06:00 Asia/Dubai and calls `POST /api/service/schedules/product-rescore/start` with the header `x-scheduler-key` (an encrypted n8n credential created from `N8N_SCHEDULER_KEY` in `.env` at import time).
2. The API opens one run per workspace with idempotency key `scheduled-YYYY-MM-DD` (Dubai date) and returns only runs that still need executing, each with its own per-run token. Succeeded or running runs are not returned; failed runs from the same day are reopened with `attempts + 1`.
3. n8n calls `POST /api/service/runs/:runId/product-rescore` once per returned run (3 tries). A run that ends `failed` makes the n8n execution fail, so it shows in n8n's log.
4. This is the only standing credential n8n holds. The scheduler key can call only the start endpoint. It is not accepted anywhere else, and the per-run token and JWT secret are not accepted as a scheduler key.

## WhatsApp Business Platform: what is needed before real messages

Only the official WhatsApp Business Platform (Cloud API) will be used. The inbox, consent rules, draft approval and the `WhatsAppBusinessChannel` adapter skeleton exist; real sending is deliberately disabled (`send` always throws) until all of the following exist and the integration is switched to `live` by an administrator in Phase 6:

1. A Meta developer app with the WhatsApp product added.
2. A verified Meta Business account (Business Verification).
3. A WhatsApp Business phone number registered to the Cloud API. A personal WhatsApp account or the WhatsApp Web client cannot be used.
4. A permanent system-user access token with the `whatsapp_business_messaging` permission, stored in a secret store, never in the repository.
5. The app secret, used to verify the `X-Hub-Signature-256` header on webhook calls (already implemented and tested).
6. A public HTTPS webhook URL for inbound messages, and approved message templates for anything sent outside the 24-hour customer service window (the consent rule already blocks business-started messages without opt-in).

Each item costs time or money to obtain; nothing has been purchased or requested.

## n8n reminder contract (Phase 3)

1. Every 15 minutes n8n calls `POST /api/service/schedules/follow-up-reminders/start` with the scheduler key.
2. The API opens one run per workspace that has due, un-reminded follow-ups on leads that are still open (key `followups-YYYY-MM-DDTHH:mm` in 15-minute Dubai buckets) and returns each with a per-run token. A workspace with nothing due gets no run.
3. n8n calls `POST /api/service/runs/:runId/follow-up-reminders` per run (3 tries). The API creates one in-app notification per recipient (the assignee, or owners and admins if there is none) and sets `reminder_sent_at`, per follow-up in its own transaction.
4. If any reminder cannot be created the run is `failed`, the n8n execution ends in `error`, the failed reminder stays un-reminded, and the next tick (or a retry in the same bucket) creates only the missed one. Duplicates are impossible (unique dedupe key).
5. A follow-up that becomes due is reminded at the next tick, so within about 15 minutes.
6. Real delivery channels for staff reminders (email, chat) are not built; reminders are in-app only.

## Meta Marketing API: what is needed before real ads

Campaigns, creatives, audiences, approvals and spend caps exist and run against a mock provider. `MetaMarketingProvider` is a deliberate, fail-closed placeholder: every call is refused, with or without credentials. Real publishing needs a separate, reviewed release after all of this exists:

1. A **Meta developer app** (Business type) with the Marketing API product added. Setting: `META_APP_ID`, `META_APP_SECRET`.
2. A **verified Business Manager** (Business Verification) that owns the ad account.
3. An **ad account** in good standing with a payment method on file (a real cost: Meta bills it directly). Setting: `META_AD_ACCOUNT_ID` (format `act_123...`).
4. A **Facebook Page** the ads run as, and optionally an Instagram account linked to it. Setting: `META_PAGE_ID`.
5. A **system-user access token** with `ads_management` and `ads_read`. These permissions need **App Review / Advanced Access** from Meta for production use. Setting: `META_ACCESS_TOKEN`. Store it in a secret manager in production, never in the repository. It is only ever read on the server and is redacted from logs, errors and responses.
6. For conversion tracking: a **Meta Pixel / Conversions API** dataset. Not built yet. Until it exists there are no real conversion numbers.
7. Compliance: Meta advertising policies, including the special rules for health, finance and certain products. The claim checks here are a safety net, not a policy review.

`GET /api/w/:ws/marketing/provider` and the Ad performance page list which of the five settings are still missing (names only, never values). Even with all five set and a workspace switched to `live`, this build refuses to publish.

Nothing has been purchased or requested, and no Meta account has been contacted.

## n8n campaign metrics contract (Phase 4)

1. Every hour at :05 n8n calls `POST /api/service/schedules/campaign-metrics/start` with the scheduler key.
2. The API opens one run per workspace that has an active campaign (key `metrics-YYYY-MM-DDTHH`, Dubai hour) and returns a per-run token for each. A workspace without active campaigns gets no run.
3. n8n calls `POST /api/service/runs/:runId/campaign-metrics` per run (3 tries). The API upserts the simulated daily rows (only ever growing), applies the spend cap, creates budget alerts (unique per campaign and threshold), pauses a campaign that reached its cap, and completes campaigns past their end date.
4. If a campaign fails, the run is `failed` (n8n ends in `error`), the other campaigns are still refreshed, and the next tick or a retry in the same hour re-opens the run. Rows are idempotent, so nothing is duplicated.
5. Everything this workflow writes is labelled `simulated`. It never contacts Meta.

## Shipping carrier: what is needed before real shipments

Packing, tracking numbers, expected dates and delivery exceptions work against a demo carrier (tracking numbers start `MOCK-`). `LiveCarrier` is a fail-closed placeholder: every call is refused, with or without credentials, so no parcel can be claimed that does not exist. A real release needs:

1. A **contract and account** with a UAE carrier or aggregator (for example Aramex or a local aggregator) with API access. Settings: `CARRIER_API_KEY`, `CARRIER_ACCOUNT`.
2. The carrier's **booking, label, tracking and cancellation endpoints**, its service areas and its cash-on-delivery remittance terms. Cost: per-parcel fees billed by the carrier.
3. **Tracking updates** into the API (webhooks or polling) to replace the Simulate buttons, with signature verification.

## Payment provider: what is needed before real refunds

Payments are recorded by a person ("paid" or "unpaid"); no payment service is contacted. Refunds are accepted by a mock and labelled **Refund simulated**. `LivePayment` refuses every call. A real release needs:

1. A **merchant account** with a UAE-capable payment provider (card acquiring and refunds API). Setting: `PAYMENT_SECRET_KEY` (a key that is allowed to refund).
2. The provider's **refund and reconciliation** rules (partial refunds, time limits, fees) mapped onto the existing safeguards: admin-only approval, cap at the order total, one call per refund.
3. For card orders: the original **payment reference** per order, which this build does not store because it never takes a payment.

Cash-on-delivery refunds are a manual bank or cash process; the app only records them.

## Online store: what is needed before real orders are imported

**Import demo store orders** adds two fixed SAMPLE orders (idempotent by external id, always as drafts, marked "demo store sample"). `LiveStore` refuses every call. A real release needs:

1. A **Shopify or WooCommerce store** and an admin API token with read access to orders, products and inventory. Settings: `STORE_URL`, `STORE_ACCESS_TOKEN`.
2. A SKU mapping between store products and the catalogue (matching by SKU is built), plus a decision on whether stock is written back to the store (not built).
3. Order webhooks with signature verification instead of the manual import button.

`GET /api/w/:ws/operations/providers` and the Operations page list which settings are missing (names only, never values). Even with every setting present and a workspace switched to `live`, this build books, charges and imports nothing.

## n8n operations contracts (Phase 5)

**Operations alerts** (every 30 minutes):
1. n8n calls `POST /api/service/schedules/ops-alerts/start` with the scheduler key.
2. The API opens one run per workspace that has something new to announce (key `ops-alerts-YYYY-MM-DDTHH:00|30`, Dubai time) and returns a per-run token. A failed run in the same slot is reopened even if nothing new was found.
3. n8n calls `POST /api/service/runs/:runId/ops-alerts` per run (3 tries). The API creates one notification per problem and recipient (unique on user, kind and dedupe key), so repeats and overlaps create nothing twice.
4. If an alert cannot be created the run is `failed` and n8n ends in `error`; the other alerts still go out; the next tick re-opens the same run.

**Daily operations summary** (18:00 Dubai, hourly retries until 22:00): `POST /api/service/schedules/ops-daily-summary/start` opens one run per workspace per date (`daily-summary-YYYY-MM-DD`), then `POST /api/service/runs/:runId/ops-daily-summary` stores the summary (one row per date) and notifies owners and admins once.

Neither workflow contacts any carrier, payment provider or store.

## Integration health in the app (redesign)

The **Integrations** page (and `GET /api/w/:workspaceId/integrations`) lists n8n, WhatsApp Business, Meta Ads, Shipping carrier, Payment provider, Online store and AI provider with: purpose, status (*Connected*, *Demo mode*, *Not configured*, *Error*), required permissions, the credential **names** still missing, capabilities, last success, last error, retry behaviour and setup instructions. Rules:

- Only **n8n** can be *Connected*, and only while its health check answers. Everything else is *Demo mode* (the default), *Not configured* (switched to live without credentials) or *Error* (switched to live with credentials, but the live adapter is not implemented in this build).
- **Test connection** (admin or owner) pings n8n for real. For every other provider it contacts nothing and reports `demo`, `not_configured` or `not_enabled`. Each test is written to the audit log.
- WhatsApp credential names shown (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`) and `AI_PROVIDER_API_KEY` are the names the page asks for; they are not read by any code yet because those adapters send nothing in this build.
- A "last success" on a demo provider is a **simulated job** (for example the hourly simulated metrics refresh) and is labelled that way. It is never a sync with the real platform.
