# Nexa Commerce OS

AI-assisted e-commerce operations platform for UAE businesses. This repository contains **Phase 1 (foundation)**, **Phase 2 (product and supplier intelligence)** and **Phase 3 (leads, CRM and unified inbox)**, **Phase 4 (marketing and Meta Ads, demo mode)** and **Phase 5 (orders and operations, demo mode)**. See [docs/STATUS.md](docs/STATUS.md) for exactly what works, what is tested and what is mocked.

> Everything labelled **DEMO MODE** is simulated. No live WhatsApp, Meta, store or courier integration exists yet. **No real message is ever sent and no real ad is ever published or paid for**: the inbox talks to a mock channel and campaigns to a mock provider until authorised WhatsApp Business and Meta accounts are configured (see [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)).

## What you need

| Tool | Version checked | Notes |
|---|---|---|
| Node.js | 24.x | n8n 2.x requires Node 24 or newer |
| npm | 11.x | Ships with Node |
| Microsoft Edge or Chrome | any recent | Only for the automated browser check (`npm run ui:check`) |
| Docker | optional | Not required. PostgreSQL runs from an npm package for local dev |

## First-time setup (Windows PowerShell, once)

Run from the repository folder.

```powershell
# 1. Install dependencies
npm install

# 2. Create your .env (never commit it) and fill in three secrets
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # paste into JWT_SECRET
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"   # paste into N8N_SERVICE_KEY
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"   # paste into N8N_SCHEDULER_KEY

# 3. Install n8n Community Edition into its own folder (internal tool, large: ~2,300 packages)
cd tools\n8n; npm install n8n; cd ..\..

# 4. Start PostgreSQL (also applies the database migrations), then load the demo data
npm run services:start -- db
npm run db:seed

# 5. Load the n8n workflows (imports and publishes them; n8n must not be running yet)
npm run n8n:import

# 6. Start everything else
npm run services:start
```

`npm install n8n` took 55 minutes on the development machine because of Windows file scanning. Excluding `tools\n8n` from antivirus scanning speeds it up.

## Start, stop and check everything (daily use)

```powershell
npm run services:start      # starts PostgreSQL, API, web app and n8n in the background, applies migrations
npm run services:status     # shows which of the four are running
npm run services:stop       # stops all four (PostgreSQL is shut down gracefully; no data is deleted)
```

Open **http://localhost:5173**. The first start of PostgreSQL takes about a minute.

Act on individual services by naming them (`db`, `api`, `web`, `n8n`):

```powershell
npm run services:stop -- api n8n      # stop only the API and n8n
npm run services:start -- api n8n     # start only those
```

| Service | Address | Log file |
|---|---|---|
| Web app | http://localhost:5173 | `.data\logs\web.log` |
| API | http://localhost:4000/api/health | `.data\logs\api.log` |
| n8n (internal, never for clients) | http://localhost:5678 | `.data\logs\n8n.log` |
| PostgreSQL | localhost:5432, database `nexa` | `.data\logs\db.log` |

Always stop with `services:stop`, not by closing windows or killing node, so PostgreSQL shuts down cleanly.

### Starting each service by hand instead (four windows)

```powershell
npm run db:start      # window 1
npm run dev:api       # window 2  (API with auto-reload)
npm run dev:web       # window 3
npm run n8n:start     # window 4
```

## Phase 3: leads, inbox and reminders

Open **Leads**, **Inbox** and **Follow-ups** in the sidebar. The demo workspace has 7 leads (every consent state and several sources), follow-ups (two overdue, which the reminder workflow turns into reminders on your Overview within 15 minutes) and 5 WhatsApp-style conversations.

- **Lead capture** records the source and the messaging consent (unknown, requested, granted, opted out). A duplicate phone number or email is detected in any format (`050 123 4567`, `+971501234567`, `00971…`) and refused, naming the existing lead. The same number may exist in a different client's workspace.
- **Inbox** shows conversations, message history and the lead each belongs to. **Generate reply draft** writes a proposal using only your catalogue (product names and the selling price from the database) and shows the facts it used. **Nothing is sent until a person clicks Approve.** Anything it has no data for (stock, delivery, discounts, refunds, payment methods, Arabic text) becomes a holding reply and hands the conversation to a person.
- **Human handoff:** take over, return to the assistant, or ask a person to take over. Every action is in the conversation history.
- **Consent rules:** a customer who opted out is never messaged. Without consent you may only reply within 24 hours of the customer's own message.
- **Demo mode:** replies are accepted by a mock channel and labelled "Simulated". Use **Simulate a new customer** and **Simulate the customer replying** to test the flow.

## Phase 4: marketing and Meta Ads (demo mode)

Open **Campaigns**, **Audiences** and **Ad performance**.

- **Plan a campaign:** a rule-based planner (it says it is not an AI language model) proposes ad copy, creative briefs, an audience, a budget and duration, risk warnings, assumptions and missing information. Prices, names and break-even CPA come from your catalogue and product economics, never from hardcoded values.
- **Approval and spend safeguards:** Draft, Pending approval, Approved, Active (simulated), Paused, Completed. An admin or owner must approve and activate. Approval records who, when, the approved budget and the campaign version. Any change to budget, dates, product, audience or creatives withdraws it. An approval can activate a campaign once. Budget limits and spend caps are enforced on the server.
- **Claims:** copy that states a wrong price, a discount, free delivery, a guarantee, a superlative, scarcity or a health claim cannot be submitted.
- **Meta:** a `MarketingProvider` interface with a mock and a Meta adapter that fails closed (it can never publish). Required credentials are listed in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).
- **Metrics:** seeded demo campaigns and an hourly n8n job produce SIMULATED spend, impressions, clicks, orders, CPA and ROAS. Every one is labelled simulated and none is ever mixed with Meta data.

To test roles by hand: `npm run db:add-user -- ops@nexa.demo operator nexa-demo-store` (or `admin`, `viewer`, `owner`). The password is `SEED_PASSWORD`.

## Phase 5: orders and operations (demo mode)

Open **Orders**, **Fulfilment**, **Inventory**, **Returns** and **Operations**. The demo workspace has 11 orders at every stage, stock for the five products (one low, one out of stock), a delayed shipment, a delivery exception, a return waiting for a decision, a simulated refund and three complaints. Every customer is marked "(demo)".

- **Orders:** list, search (number, name, phone in any format), filters, details with a status history. A new order is a draft; the server prices every line from the catalogue and calculates subtotal, discount, delivery and total in exact fils (a price or total sent by a browser is ignored). The name, description and price of each line are **copied when the order is made**, so later catalogue changes never alter it, and the database itself refuses to change a line once the order leaves draft. Statuses: Draft, Confirmed, Processing, Ready to ship, Shipped, Delivered, Cancelled, Return/refund requested, Returned. Only the listed transitions are allowed and a repeated click is harmless.
- **Stock:** on hand, reserved and available per product. **Confirming** an order reserves its stock all-or-nothing (an order that cannot be covered reserves nothing and says what is short); **cancelling** releases it; **shipping** takes it out of stock. Reservations are single guarded SQL statements, so simultaneous orders can never oversell, and each stock line moves at most once. Manual changes need a reason and cannot go below zero or below what open orders hold. Every change is in the movement history.
- **Fulfilment and shipping:** packing creates the shipment; shipping books it with a **demo carrier** (tracking numbers start `MOCK-`; no real parcel exists) and records tracking and an expected date. A carrier failure leaves the order untouched and can be retried. A **Simulate** control stands in for carrier tracking events. Delivery exceptions (failed attempt, customer unavailable, address problem, damaged, delayed, lost) are recorded and must be resolved before delivery.
- **Returns, refunds and complaints:** an operator can request a return for a delivered order; only an **admin or owner** can approve, reject, process a refund or complete it (an operator's attempt is refused and audited). The stages are labelled honestly: Requested, Approved, **Refund simulated** (a demo payment provider accepted it; **no real money moves**), Completed. A refund can never exceed what is left on the order, cannot be sent for an unpaid order, and is processed exactly once however often it is asked. Complaints have severity, an owner (a workspace member), notes and a status history; resolving needs a resolution and closing needs an admin.
- **Customer view:** each order has a customer-facing summary (items, totals, delivery, tracking). It never contains internal notes, supplier costs or margins.
- **Operations dashboard:** needs-attention tiles (orders waiting, low or out of stock, delayed shipments, exceptions, returns awaiting a decision, unresolved complaints), the rules behind them, the demo-mode status of shipping, payment and store, and daily summaries. **Import demo store orders** adds two clearly marked SAMPLE orders (once).
- **Automation (n8n):** *Operations alerts* every 30 minutes creates one in-app notification per problem for owners and admins (low stock, delayed shipment, delivery exception, order waiting, complaint unresolved over 48 hours, return waiting over 24 hours) and never repeats it. *Daily operations summary* stores a summary at 18:00 Dubai. Details in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).
- **Integrations:** `CarrierProvider`, `PaymentProvider` and `StoreProvider` each have a mock and a live adapter that **fails closed** (it can never claim a real shipment, refund or import). The credentials a real connection would need are listed on the Operations page and in the integrations document.

## The redesigned interface

The dashboard was redesigned around one journey: **discover products, validate suppliers, confirm profitability, prepare marketing, approve and launch campaigns, capture orders, optimise.**

- **Navigation:** seven areas in a deep-navy sidebar (Overview, Product Discovery, Suppliers & Costs, Marketing Studio, Sales & Orders, Automation & Integrations, Workspace Settings). It collapses to icons, becomes a drawer on narrow screens, highlights the current page, and shows breadcrumbs, a real notification bell and an account menu. A workspace switcher appears for users who belong to more than one workspace. All earlier routes still work.
- **Guided workflow:** the Overview and every product page show six stages. Each state (Not started, In progress, Needs attention, Awaiting approval, Blocked, Completed) is calculated on the server from real records and integration health, never from which pages were opened. Missing requirements are listed and each stage links to the page that fixes it.
- **Honest data:** every figure says what it is: **Real**, **Verified**, **Estimate**, **Assumption**, **Simulated** or **Demo**. Demo and test orders are excluded from real sales, simulated ad metrics are never mixed with real ones, and the sales stage can never be "complete" because no conversion tracking exists.
- **New screens:** Product Discovery (evidence, margin, competition, sortable), Quote comparison, Approvals, Content & Creatives, SEO & Keywords and Social Calendar (honest "not connected" states), Sales report, and Integrations (health, missing credentials by name, test connection).
- **Interaction:** a shared component set (dialogs, drawers, confirmation, toasts, skeleton loading, empty and error panels), short transform-and-opacity animations, visible keyboard focus, a skip link, and full `prefers-reduced-motion` support. There is no new animation or icon dependency.
- **Theme:** one light theme with a navy sidebar. Automatic dark mode was removed on purpose: a half-dark content area beside a navy sidebar was inconsistent.

## Demo logins

All three use the password from `SEED_PASSWORD` in `.env` (default `ChangeMe-Demo-123`, development only).

| Email | Workspace | Role | Use it to |
|---|---|---|---|
| `owner@nexa.demo` | Nexa Demo Store | owner | Test everything |
| `viewer@nexa.demo` | Nexa Demo Store | viewer | Confirm write buttons are hidden and blocked |
| `owner@other.demo` | Other Client Co | owner | Confirm one client cannot see another's data |

The manual browser testing checklist is in [docs/MANUAL-TEST-CHECKLIST.md](docs/MANUAL-TEST-CHECKLIST.md).

## Verify it works

```powershell
npm run typecheck        # TypeScript across all packages
npm test                 # 580 unit and API integration tests (87 shared + 493 API; starts a throwaway PostgreSQL on port 54329)
npm run smoke            # 73 end-to-end checks against the RUNNING stack: API, database, n8n round trip. It adds a few labelled "Smoke Test (demo)" orders each run
npm run ui:check         # 105 browser checks in headless Edge/Chrome on an isolated scratch database
```

`ui:check` uses its own database (`nexa_uitest`, dropped afterwards), API (port 4100) and web server (port 5174). It never touches your demo data. n8n must be running for its automation steps.

## n8n workflows

| Workflow | Trigger | What it does |
|---|---|---|
| Nexa - Product score refresh | "Run now" in the dashboard (admin) | Rescores every active product, reports success or failure to the API |
| Nexa - Scheduled product score refresh | Daily at 06:00 Asia/Dubai | Asks the API to open today's run for every workspace, then rescoring runs for each |
| Nexa - Simulated campaign metrics | Hourly at :05 | Refreshes the SIMULATED daily metrics of active campaigns, enforces the spend cap, raises budget alerts. Starts no run when no campaign is active |
| Nexa - Operations alerts | Every 30 minutes | Announces low stock, delayed shipments, delivery exceptions, waiting orders, old complaints and returns waiting for a decision, once each. Starts no run when there is nothing new to announce |
| Nexa - Daily operations summary | Daily at 18:00 Asia/Dubai (retried hourly until 22:00 if it failed) | Stores the day's operations summary and notifies owners and admins once |
| Nexa - Follow-up reminders | Every 15 minutes | Asks the API which workspaces have follow-ups that are due, then creates one in-app reminder per follow-up for the person responsible. Starts no run when nothing is due |

```powershell
npm run n8n:executions            # last 20 n8n executions (status success or error), read from n8n's own database
npm run n8n:executions -- 50
npm run services:stop -- n8n; npm run n8n:import; npm run services:start -- n8n     # after editing a workflow file
```

Edit workflows only in `automation\n8n\workflows` and re-import. The daily schedule is the real 06:00 cron unless you set `N8N_SCHEDULE_CRON` for a test import (for example `$env:N8N_SCHEDULE_CRON="* * * * *"; npm run n8n:import`). Re-import without it to restore the real schedules (06:00 score refresh, hourly metrics at :05, reminders every 15 minutes, operations alerts every 30 minutes, daily summary at 18:00).

The scheduler key from `.env` is loaded into n8n as an encrypted credential at import time. It is never written to the repository.

## Backups

```powershell
npm run backup     # writes every table to .data\backups\nexa-<timestamp>.json (a development safety copy)
```

Real database backups and restore drills are planned for Phase 6.

## Troubleshooting

- **A callback to the API fails from n8n:** use `127.0.0.1`, not `localhost`, in `API_PUBLIC_URL` and `N8N_BASE_URL`. n8n resolves `localhost` to IPv6 and the API listens on IPv4.
- **`services:start` says NOT READY:** read the log named in the message under `.data\logs`.
- **Port already in use:** run `npm run services:status`. Stop the owner with `services:stop`.
- **Forgot the demo password:** it is `SEED_PASSWORD` in `.env`. It is only applied when a user is first created.
- **n8n asks you to create an owner account when you open http://localhost:5678:** that is n8n's own editor login for our team. Clients never receive it.

## Layout

```
apps/api            Fastify REST API, services, DB access, migrations, seed, tests
apps/web            React + TypeScript dashboard (Vite)
packages/shared     Zod contracts, cost and scoring maths, CSV parser (shared by API, UI, tests)
automation/n8n      Version-controlled n8n workflow definitions
scripts             Service manager, n8n runner, smoke test, browser check, backup
docs                Architecture, licensing, integrations, status, manual test checklist
```

## Using Docker instead (optional)

Install Docker Desktop, then `docker compose up -d`. Point `DATABASE_URL` at it (same default) and, because n8n then runs in a container, set `API_PUBLIC_URL=http://host.docker.internal:4000` in `.env`. The `services:*` scripts manage the npm-embedded database and would conflict on port 5432, so use `services:start -- api web` in that case.

## Documentation

- [Architecture and database design](docs/ARCHITECTURE.md)
- [n8n licensing and client access](docs/LICENSING.md)
- [Integrations, credentials and permissions still needed](docs/INTEGRATIONS.md)
- [Project status](docs/STATUS.md)
- [Manual browser test checklist](docs/MANUAL-TEST-CHECKLIST.md)
