# Project status

Last updated 2026-10-23. **Phases 1 to 5 are built and verified in demo mode, and the interface has been redesigned.** Phase 6 (production hardening, live integrations) has not been started. **This is not production-ready** (see "Not verified / limits").

## UI redesign and guided workflow: verification gate (actual results, run 2026-10-23)

The dashboard was redesigned as one product-to-order journey (see the README section "The redesigned interface" and ARCHITECTURE "Front end structure and the redesign"). Backend and business rules were not changed; six read-only endpoints and four additive product-list fields were added.

| Check | Result |
|---|---|
| `npm run typecheck` (shared, api, web) | clean |
| Shared unit tests | 87 of 87 pass (57 before; 30 new for the workflow stage rules and next actions) |
| API integration tests | 493 of 493 pass (445 before: 47 new for workflow, integrations, quotes, sales report, product list fields, plus 1 for the run-history limit) |
| `npm run build -w @nexa/web` | succeeds (JS 639 kB, 174 kB gzipped; Vite warns the bundle is over 500 kB) |
| `npm run smoke` against the live stack | 73 of 73 pass (58 before) |
| `npm run ui:check` (headless Edge, isolated scratch database) | 105 of 105 pass (87 before) |

What the browser check now proves, beyond the earlier scenarios: seven navigation areas with an active highlight and matching breadcrumbs; every new page opens; six workflow stages whose states come from the data (SEO and social never complete, sales never complete); Real, Simulated and Demo tags on the KPIs; sortable Product Discovery with an honest research dialog; focus trapping, an inert background and focus return in dialogs; Escape cancelling a confirmation; the quote comparison and its dialog; Approvals, Content, SEO and Social pages; the sales report and attribution notice; integrations (only n8n connected, credential names but no secrets, test connection toast); notifications and the account menu; sidebar collapse that survives a reload; the workspace switcher for a user in two workspaces; the narrow-screen drawer; reduced-motion durations near zero (and normal durations otherwise); the skip link; and no horizontal scrolling at phone width on 27 pages.

Pages inspected as screenshots (looked at, not only asserted): sign-in, Overview (desktop and phone), Product Discovery, Quote comparison (tablet), Integrations, Sales report, Approvals. Two defects were found this way and fixed: a legacy `.bar` style squashing the chart bars, and the page header overflowing on a phone.

Real bugs the redesign testing found and fixed: a closing dialog's overlay swallowed clicks for 160 ms; focus was moved to the content twice under React StrictMode; the breadcrumb could push the account menu off a phone screen; controls scrolled into view could sit under the sticky top bar; an incomplete quotation (no shipping) could be marked "lowest".

Limits of the redesign:
- **No automatic dark mode** (removed on purpose; one consistent light theme with a navy sidebar).
- **Not built because no data source exists:** product discovery from marketplaces, SEO keyword data, social scheduling and publishing, conversion tracking and campaign attribution. Those screens say so and list what they need; they show no invented numbers.
- The workspace switcher and the account menu were exercised by the automated browser check, not by a person. Colour contrast was chosen to meet WCAG AA but was not measured with a tool.
- The bundle is not code-split (639 kB). Page transitions are CSS only; there is no exit animation between pages.
- Each `npm run smoke` run adds about 20 labelled "Smoke Test (demo)" orders (most cancelled) to the live demo data; they are excluded from real sales and carry the Demo tag.

## Phase 5 verification gate (actual results, run 2026-10-22)

| Check | Result |
|---|---|
| `npm run typecheck` (shared, api, web) | clean |
| Shared unit tests | 57 of 57 pass (12 new for order maths, lifecycle table, input rules) |
| API integration tests (real throwaway PostgreSQL) | 445 of 445 pass: 336 from Phases 1 to 4 plus 109 new (orders 26, inventory and concurrency 20, fulfilment and providers 12, returns and complaints 24, alerts and summaries 18, demo data and rollback 9) |
| `npm run build -w @nexa/web` | succeeds |
| `npm run smoke` against the live stack | 58 of 58 pass (29 before Phase 5) |
| `npm run ui:check` (headless Edge, isolated scratch database) | 87 of 87 pass (69 before Phase 5), no JavaScript errors, failed requests or HTTP 5xx |
| Mutation checks | 15 deliberate breaks, all caught (list below) |
| n8n live | alerts and daily summary ran by themselves; API down gives an `error` execution; a failing alert marks the run `failed` and the next tick recovers it without duplicates (details below) |

The Phase 4 gate was run earlier on 2026-10-22 and is unchanged in substance: marketing tests 124, smoke 29, UI 69, all passing at that time. They still pass as part of the totals above, and the Phase 4 planner browser step needed one change (it expected "Stock levels are not recorded", which is no longer true now that stock is recorded).

Mutation checks (each break made, the relevant test file run, then restored; typecheck clean afterwards): stock guard removed (overselling), cancel no longer releases stock, shipping no longer deducts stock, repeat transition no longer a no-op, refund cap removed, refund repeatable, refund role check removed, refund allowed on an unpaid order, order list ignoring the workspace, low stock re-announced every run, carrier outage swallowed, payment outage swallowed, refund wording no longer says SIMULATED, shipments no longer labelled simulated, customer view leaking internal notes. One further mutation (stock deducted before the carrier call) survived because it is equivalent: both steps share one transaction, so a carrier failure rolls the deduction back; that behaviour is covered by the carrier-outage test.

### Live n8n verification (Phase 5)

- **Runs by themselves:** with a temporary every-minute test cron, *Operations alerts* ran and announced the seeded problems exactly once (7 found: 2 low or out of stock, 1 delayed shipment, 1 delivery exception, 1 waiting order, 1 overdue complaint, 1 return waiting). Later ticks opened no further runs (nothing new). *Daily operations summary* stored one summary per workspace and re-ticks created nothing more.
- **Alert creation fails for one item:** a temporary database fault blocked one alert type. The run was marked `failed` ("1 item(s) could not be processed"), n8n's execution ended in `error`, the independent low-stock alert still went out, and the failed item left nothing half-written. After the fault was removed the next tick re-opened the same run (attempts 2), which succeeded and created exactly the one missing alert, with no duplicates.
- **API down:** with the API stopped, both new workflows ended as `error` after about 10 seconds (3 tries); after the restart the next tick succeeded.
- The real schedules were restored by re-importing without the test cron: reminders `*/15`, score refresh `0 6`, metrics `5 *`, operations alerts `*/30`, daily summary `0 18-22` (a retry window; one run per day). The reminders tick at 15:15 and the operations alerts tick at 15:30 (success; no run was opened because nothing new needed announcing) confirmed the restore.

## Environment

Windows 10, Node 24.15, npm 11.12, no Docker, no system PostgreSQL. PostgreSQL 18.4 runs from the `embedded-postgres` npm package (a beta release, development only). n8n Community 2.44.5 is installed in `tools/n8n`. TypeScript 7.0.2, Vite 8, React 19, Fastify 5, Zod 4, Vitest 5, puppeteer-core 25 (dev only, drives your installed Edge for UI checks).

## How to start, stop and test (Windows)

```powershell
npm run services:start      # PostgreSQL, API, web app, n8n (applies migrations)
npm run services:status
npm run services:stop       # all four; PostgreSQL shuts down gracefully, no data deleted
npm run services:start -- api n8n     # or name services: db | api | web | n8n

npm run backup              # JSON copy of every table into .data\backups (do this before migrating)
npm run db:migrate          # apply new migrations (forward-only, keeps data)
npm run db:seed             # add demo data that is missing (idempotent, never deletes)
npm run services:stop -- n8n; npm run n8n:import; npm run services:start -- n8n   # after editing a workflow file

npm run typecheck
npm test                    # shared + API tests (502)
npm run smoke               # against the RUNNING stack (58 checks)
npm run ui:check            # isolated browser check (87), never touches your data
npm run n8n:executions      # last n8n executions
```

Web app http://localhost:5173, API http://localhost:4000, n8n http://localhost:5678 (internal only). Logs in `.data\logs`. Demo logins and manual test steps: [README](../README.md), [MANUAL-TEST-CHECKLIST.md](MANUAL-TEST-CHECKLIST.md) (section 9e is Phase 5). To test roles: `npm run db:add-user -- ops@nexa.demo operator nexa-demo-store`.

Manual rollback of the latest migrations (destroys that phase's data; back up first): the scripts in `apps/api/migrations/rollback`, run by hand against the database. Each is covered by a test that applies it, checks earlier phases are untouched and re-applies the migration.

## What is built

**Phase 1:** monorepo, workspace model with four roles, authentication, dashboard, migrations and seed, audit log, integration status (every integration `mock`, shown as DEMO MODE), n8n round trip with idempotent triggers and per-run tokens.

**Phase 2:** suppliers, quotes, evidence, landed cost, margin, break-even CPA, explainable scoring, comparison, editing, archiving, duplicate-quote protection, CSV quote import, daily scheduled score refresh with failure handling.

**Phase 3:** leads and CRM (source, consent, stages, owners, duplicates by phone and email in any format), unified inbox with human handoff, grounded reply drafts that need a person's approval, `MessagingChannel` with a mock and a fail-closed WhatsApp adapter, follow-up reminders through n8n.

**Phase 4:** campaigns, audiences, ad sets and creatives; a rule-based planner (not a language model); claim checks; versioned change control, one-time approvals and server-side spend limits and caps; `MarketingProvider` with a mock and a fail-closed Meta adapter; SIMULATED daily metrics refreshed hourly by n8n with budget alerts.

**Phase 5 (this phase), database migration `006_orders_operations.sql`:**
- **Orders:** list, search (number, name, phone in any format), filters by status, payment, emirate and date, details with history, link to a lead, store-import marker. Statuses Draft, Confirmed, Processing, Ready to ship, Shipped, Delivered, Cancelled, Return/refund requested, Returned with explicit transitions (409 on anything else) and an audit trail. Totals are computed on the server in exact fils; a client cannot set a price or a total. Order lines are immutable snapshots (a database trigger enforces it), and CHECK constraints make the database refuse totals that do not add up. Numbering is per workspace and safe under concurrency. Creation is idempotent with an `Idempotency-Key`.
- **Inventory:** on hand, reserved, available, reorder level, low-stock flag. Confirm reserves all-or-nothing, cancel releases, ship deducts, a return can restock. A guarded single-statement reservation plus row locks stop overselling under concurrency, and the database refuses negative stock or reserved above on hand. Each order line moves at most once per kind (unique movement key). Manual receive, remove and count need a reason and are logged.
- **Fulfilment:** packing creates a shipment; shipping books the demo carrier with an idempotency key (a carrier failure changes nothing and is retryable); tracking number, expected date, status, exceptions (six kinds) that must be resolved before delivery, and delay detection. The carrier is a `CarrierProvider` interface: mock in use, live adapter fails closed.
- **Returns, refunds, complaints:** return cases with reason, owner, history and honest stages (Requested, Approved, Refund simulated, Completed; Rejected, Withdrawn). Admin or owner approval; refused attempts audited. Refund caps, no refund on an unpaid order, exactly-once processing, optional restock. `PaymentProvider` mock in use, live adapter fails closed. Complaints with severity, category, owner (members only), notes, resolution required, closing reserved for admins.
- **Operations:** Orders, Fulfilment, Inventory, Returns (with Complaints) and Operations pages, an Overview card and alerts, a customer-facing order view without internal data, and an **Import demo store orders** button backed by a `StoreProvider` mock (two fixed samples, idempotent) and a fail-closed live adapter.
- **n8n:** *Operations alerts* every 30 minutes and *Daily operations summary* at 18:00 Dubai (retried hourly until 22:00). One in-app notification per problem per owner or admin, with a link to the record, never repeated; failures visible and recoverable.
- **Demo data:** 11 orders across every status, stock for the five products, shipments, a delayed shipment, an exception, a return waiting, a simulated refund and three complaints, built through the real services so every rule applied. Customers carry "(demo)".

## Services still in demo mode, and what activates them

| Service | Demo behaviour today | Needed to go live (names only; nothing has been bought or requested) |
|---|---|---|
| WhatsApp messaging | Mock channel; replies are "Simulated"; sending is disabled in code | Verified Meta Business account, WhatsApp Cloud API number, token, app secret, webhook URL, approved templates |
| Meta Ads | Mock provider; metrics are SIMULATED; nothing is published or spent | `META_APP_ID`, `META_APP_SECRET`, `META_ACCESS_TOKEN` (ads_management, ads_read, after App Review), `META_AD_ACCOUNT_ID`, `META_PAGE_ID`; a billing method on the ad account |
| Shipping carrier | Mock carrier; tracking numbers start `MOCK-`; delivery events are simulated by buttons | `CARRIER_API_KEY`, `CARRIER_ACCOUNT` from a UAE carrier or aggregator contract; tracking webhooks |
| Payments and refunds | Payment status is recorded by a person; refunds accepted by a mock and labelled SIMULATED | `PAYMENT_SECRET_KEY` (a key allowed to refund) from a payment provider, plus per-order payment references |
| Online store | Two fixed SAMPLE orders imported on demand | `STORE_URL` and `STORE_ACCESS_TOKEN` (orders read) for Shopify or WooCommerce; order webhooks |
| AI provider | Deterministic, rule-based drafting and planning (no language model) | An API key and a budget decision (optional) |
| n8n | Live, local, internal only (the one real service) | Private-network deployment for production, see [LICENSING.md](LICENSING.md) |

Even with every setting filled in, **this build still refuses to send a message, publish an ad, book a shipment, refund a payment or import a store order**: the live adapters are deliberate placeholders. Enabling them is Phase 6 work and a separate, reviewed release. Details: [INTEGRATIONS.md](INTEGRATIONS.md).

## Bugs found by this phase's testing and fixed

1. The new-order page rendered an empty form (the loader used for editing returned nothing for a new order). Found by the browser check; fixed.
2. A phone search typed the local way (`050...`) did not match the stored international form. Found by the order tests; fixed (any of `050...`, `50...`, `+971 50...` now match).
3. Order lines could come back in a random order (equal timestamps within one transaction). Fixed with an explicit position.
4. The rollback script forgot to remove delivery-exception notifications. Found by the rollback test; fixed.
5. A Phase 4 browser step read the product list before it had loaded (a test race, not an application bug). Fixed in the check script.

## Things you should know

- **What I changed in your live database:** a JSON backup of every table was taken first (`.data\backups`). Migration 006 is additive and the seed added data without touching existing rows. The authentication logic is unchanged.
- **Test leftovers in your live demo data, on purpose, not deleted** (so nothing was removed without your say-so): every `npm run smoke` run adds a few orders for "Smoke Test (demo)" on a product called **Smoke Test Item** (`SMOKE-ORD-1`), with a complaint, a return and a simulated refund, plus a few `failed` and `succeeded` workflow runs. They are harmless and clearly named. Failure tests from earlier phases also left a few harmless records (reminders and cancelled follow-ups titled "LIVEFAULT" and "POISON", some failed workflow runs). Archive the Smoke Test Item product if you want it out of the catalogue.
- Two demo workspaces' integration rows now include `payment` (demo).
- No new dependencies. New optional settings in `.env.example` (commented out): `CARRIER_API_KEY`, `CARRIER_ACCOUNT`, `PAYMENT_SECRET_KEY`, `STORE_URL`, `STORE_ACCESS_TOKEN`.
- **Restarts performed:** API and n8n (new code, workflows) and n8n again to restore the real schedules; the web app updated itself; the database was not restarted.

## Not verified / limits

- **Not production-ready.** Embedded PostgreSQL, `tsx` runtime, JWT in `localStorage`, in-memory login throttling, no compiled build or process manager, no real backups schedule, no encrypted per-workspace credential storage, no rate limiting beyond login: all unchanged and planned for Phase 6.
- The browser UI was checked by automation and by looking at screenshots, not by a person. The manual checklist (section 9e) is the next step.
- **Nothing real happens:** shipments, tracking, refunds and store orders are simulated. Delivery status changes only through the Simulate buttons; there are no carrier webhooks.
- A paid order that is cancelled before shipping keeps its recorded payment status: refunding it is a manual step outside the app (the return workflow only handles delivered orders).
- Partial returns are supported, but one return case is open per order at a time and completing one marks the whole order Returned; a second return on the same order is not possible afterwards.
- Stock is per product (no variants, locations or batches), and a product with no stock record cannot be ordered until stock is received. Prices are fixed to the catalogue price (no per-order price override, only a discount amount).
- VAT is shown as the 5% contained in the total; no tax invoice is generated. No customer-facing tracking page or message is sent (the customer view is an internal preview).
- Notifications are in-app only. n8n alerts nobody when an execution fails; failures show in the Automation centre, the Overview alerts and `npm run n8n:executions`.
- The schedules only run while n8n is running. A missed 30-minute slot is picked up at the next tick; a missed day's summary is retried hourly until 22:00 and then skipped.
- Test teardown prints a harmless `EBUSY` message on Windows.

## Blocking decisions and licensing

1. **n8n licence:** unchanged and compliant: fixed workflows we deploy, clients never get the editor. The two new workflows follow the same pattern. See [LICENSING.md](LICENSING.md).
2. **Carrier, payment provider and store:** you need to choose which carrier or aggregator, payment provider and store platform to connect, and when. Each involves a contract or account and possible fees, and none has been started.
3. **WhatsApp and Meta Ads:** Business verification and App Review take time and need business documents.

## Next step

Phase 6 (production hardening and live integrations) has **not** been started and will not begin until you say so. Suggested order: review the manual checklist (section 9e), then decide the carrier, payment provider and store, then production infrastructure.
