# Manual browser test checklist

Use this after `npm run services:start`. It covers every page and every visible button. Tick each box only if you saw the **Expected** result. Write down anything that differs.

**Before you start**

- [ ] `npm run services:status` shows all four services RUNNING.
- [ ] Open **http://localhost:5173** in Edge or Chrome.
- [ ] Logins (password is `SEED_PASSWORD` in `.env`, default `ChangeMe-Demo-123`):
  - `owner@nexa.demo` owner of Nexa Demo Store (use this for most steps)
  - `viewer@nexa.demo` read-only, same workspace
  - `owner@other.demo` a different client

These steps create a few test records in the demo workspace. Nothing is ever deleted: archive them afterwards if you want them out of the way.

---

## 1. Sign in

- [ ] Enter `owner@nexa.demo` with a wrong password, click **Sign in**. **Expected:** red message "Invalid email or password"; you stay on the sign-in page.
- [ ] Enter the correct password, click **Sign in**. **Expected:** the Overview opens; the sidebar shows "Nexa Demo Store".

## 2. Overview, navigation and layout

- [ ] **Sidebar:** deep-navy sidebar with seven areas: **Overview**, **Product Discovery**, **Suppliers & Costs**, **Marketing Studio**, **Sales & Orders**, **Automation & Integrations**, **Workspace Settings**. Only the area you are in is open. Click another area name: it opens like an accordion. The current page is highlighted with a violet bar.
- [ ] **Breadcrumb** at the top matches the page (for example *Suppliers & Costs / Quote comparison*). On an order or campaign page it ends with the record.
- [ ] **Collapse:** click the double-arrow at the top of the sidebar. **Expected:** it shrinks to icons (hover shows the area name). Reload the page: it stays collapsed. Click again to expand.
- [ ] **Account menu** (top right): your name, email, workspace and role, **Workspace settings**, **Integrations**, **Sign out**. Press Escape to close it. **Notifications** (bell): real alerts (low stock, delayed shipment, follow-ups). Click one: the right page opens. **Mark all read** works.
- [ ] **Header and KPIs:** the primary button reads **Continue: <the next unfinished stage>**. Six figures are labelled **REAL**, **SIMULATED** or plain counts; "Real orders, 30 days" says how many demo orders were excluded; "Ad spend" is **SIMULATED** with "Meta is not connected".
- [ ] **Product-to-order workflow:** six stages (Product Discovery, Supplier Validation, Product Economics, SEO & Social Preparation, Campaign Approval and Launch, Sales Measurement and Optimization), each with a state (*Completed*, *In progress*, *Needs attention*, *Awaiting approval*, *Blocked*, *Not started*). With the demo data: the first three are *Completed*, SEO & Social is *In progress* (it can never complete: no keyword or social data source), the campaign stage is *Awaiting approval*. Click **Details for all 6 stages**: each shows what is missing and the evidence with dates. Click a stage: its page opens.
- [ ] **Next actions** lists up to eight prioritised items (delivery exception, campaign waiting for approval, out of stock, delayed shipment...). Click one: the exact page opens.
- [ ] **Activity sections** (Product research activity, Supplier quote activity, Recent orders, Integrations needing attention, Automation, Reminders, Top scored products) each load on their own; orders from the demo data show a **DEMO** tag.
- [ ] **Business snapshot** (Leads and inbox, Marketing, Operations) counts link to their pages.
- [ ] **Loading:** reload the page. **Expected:** grey placeholder shapes (no flash of empty content), then the real content.
- [ ] **Narrow window:** shrink the window below about 900 pixels. **Expected:** the sidebar becomes a drawer opened by the menu button (top left); Escape or a click outside closes it; no horizontal page scrolling.
- [ ] **Keyboard:** reload and press Tab once. **Expected:** a "Skip to content" link appears; Enter moves to the page content. Every button and link shows a visible focus outline.
- [ ] **Reduced motion:** turn on "Show animations" off in Windows (Settings, Accessibility, Visual effects) and reload. **Expected:** no page, menu or dialog animation.

## 3. Product Discovery (Products)

- [ ] The page is titled **Product Discovery**. Table columns: Product (with category, status and competition and its source tag), Price, **Supplier** (No supplier quote, Quote unverified or Quote verified), **Margin** (with VERIFIED, ESTIMATE or ASSUMPTION and the break-even CPA, or "Needs a quote"; "shipping missing" in red when it is not entered), **Score** (with confidence), **Evidence** (count and how long ago), **Next step** (a link). Scored products show a number and band; others show "not scored". Click a column heading to sort; click again to reverse.
- [ ] **Category** and **Search** narrow the list; **Region** shows the UAE only. **Start research** opens a dialog: manual entry and CSV import are *Available*, the score refresh shows whether n8n is reachable, and "Marketplace and trend research" is *Not configured* with the reason. Press Escape: it closes and focus returns to the button. (Admins can click **Refresh scores now**; the job status shows above the table and updates while it runs.)
- [ ] **Show** menu: choose **Archived**. **Expected:** "No archived products." (or only archived ones). Switch back to **Active**.
- [ ] While the page loads you briefly see "Loading…" (easiest to see after a page refresh).

## 4. Add, edit, archive a product

- [ ] Click **Add product**. Enter SKU `NX-LED-001` (already exists), name `Dup`, price `10`, click **Save product**. **Expected:** red error "SKU "NX-LED-001" already exists in this workspace".
- [ ] Change SKU to `MANUAL-001`, name `Manual Test Gadget`, price `129`, click **Save product**. **Expected:** green "Product added." and the product appears in the table.
- [ ] On that row click **Edit**. **Expected:** the product page opens with an "Edit product" form. Change the name to `Manual Test Gadget v2`, click **Save changes**. **Expected:** green "Product updated." and the new name in the heading.
- [ ] Click **Edit product**, set price to `0`, click **Save changes**. **Expected:** the browser blocks it or a red error mentions the price. Click **Cancel**: the form closes.
- [ ] Click **Archive product**, accept the confirmation. **Expected:** "Product archived." and a banner "This product is archived…". The **Edit product** button and the add-quote and add-evidence forms are gone.
- [ ] Click **Restore product**. **Expected:** "Product restored." The banner disappears and the forms return.
- [ ] Back on **Products**: click **Archive** on the `Manual Test Gadget v2` row, accept. **Expected:** "archived." and the row disappears. Set **Show** to **Archived**: the row is there. Click **Restore**: "restored." Set **Show** to **Active**: it is back.

## 5. Compare

- [ ] Tick two products that have quotes (for example Rechargeable LED Desk Lamp and Neck and Shoulder Massager). **Compare selected (2)** becomes enabled. Click it. **Expected:** a table with landed cost, margin, break-even CPA, estimated CPA, net profit per order, score and confidence for both.
- [ ] Go back, tick Rechargeable LED Desk Lamp and Mini Dash Camera, click **Compare selected (2)**. **Expected:** red message "Add at least one supplier quote…" with a **Try again** button; clicking it shows the same message (it is correct).

## 6. Product page: economics, quotes, evidence

Open **Rechargeable LED Desk Lamp**.

- [ ] **Cost breakdown** shows landed cost, gross profit and margin, break-even CPA, estimated CPA, net profit per order, break-even ROAS.
- [ ] **Score** shows a total out of 100, a confidence percentage, five factors each with points, an explanation and a tag (**verified**, **estimate** or **assumption**), and a caveat line "…does not predict sales or guarantee success".
- [ ] Change **Ad cost per click** to `3`, click **Recalculate**. **Expected:** Estimated CPA becomes AED 100.00 and the net profit and score change.
- [ ] Click **Save score snapshot**. **Expected:** green "Score snapshot saved." and an entry under **Saved score history**.
- [ ] **Add quote:** choose a supplier, unit price `4.5`, currency `USD`, FX `3.6725`, click **Add quote**. **Expected:** the quote appears in **Supplier quotes**.
- [ ] Enter the same unit price `4.5` again and click **Add quote**. **Expected:** red "This supplier already has a quote for this product with the same price, currency, MOQ and date".
- [ ] **Add evidence:** type "Manual test evidence", strength `70`, click **Add evidence**. **Expected:** it appears in **Demand evidence** with its tag.
- [ ] Open a made-up address such as `http://localhost:5173/products/00000000-0000-4000-8000-000000000000`. **Expected:** "Product not found" with **Try again**.

## 7. Import supplier quotes (CSV)

On **Products** click **Import quotes (CSV)**.

- [ ] **Validate only** and **Import quotes** are greyed out while there is no CSV.
- [ ] Click **Download CSV template**. **Expected:** a file `supplier-quotes-template.csv` downloads.
- [ ] Paste this and click **Validate only**:
  ```
  sku,supplier_name,unit_price
  NOPE-999,Istanbul Home Supply,5
  NX-ORG-004,Nobody Ltd,abc
  ```
  **Expected:** red "Nothing was imported. 3 problem(s) found in 2 data row(s); 0 row(s) were fine." and a table listing CSV row 2 (sku), row 3 (supplier_name) and row 3 (unit_price). Row 1 is the header.
- [ ] Replace the text with this, click **Validate only**:
  ```
  sku,supplier_name,unit_price,currency,fx_to_aed,moq,lead_time_days,intl_shipping_per_unit_aed,duty_rate_percent,clearance_handling_per_unit_aed,quality,quoted_at,notes
  NX-ORG-004,Istanbul Home Supply,36.50,TRY,0.11,100,28,4.5,5,0.5,estimate,2026-10-20,Manual test quote
  ```
  **Expected:** green "Valid: all 1 row(s) can be imported. Nothing was saved yet."
- [ ] Click **Import quotes**. **Expected:** green "Imported 1 quote(s)." Check the Foldable Closet Organiser Set page: the new quote is listed.
- [ ] Click **Import quotes** again. **Expected:** red, duplicate of a quote that already exists.
- [ ] Click **Choose CSV file** and pick a `.csv` file. **Expected:** its name appears and the text fills the box. Click **Clear**: everything resets.

## 8. Suppliers

- [ ] Open **Suppliers**. Set **Show** to **Archived**: "No archived suppliers." Switch back to **Active**.
- [ ] Add supplier `Manual Supplier`, country `Oman`, click **Save supplier**. **Expected:** green "Manual Supplier added." and a new row.
- [ ] Click **Edit** on it, change country to `Bahrain`, click **Save changes**. **Expected:** "Manual Supplier updated." and Bahrain in the row. Click **Edit** again then **Cancel**: the form returns to "Add supplier".
- [ ] Click **Archive**, accept. **Expected:** "Manual Supplier archived." and it leaves the list. **Show: Archived** lists it. Click **Restore**: "restored."
- [ ] Archive the supplier, then try to add a quote from it on a product page. **Expected:** it is not offered in the supplier menu. Restore it afterwards.

## 9. Automation centre (needs n8n running)

- [ ] **Schedule:** line says "Daily at 06:00 (Asia/Dubai) by the n8n schedule".
- [ ] Click **Run now**. **Expected:** green "Workflow started. This page updates automatically when it finishes." Within a few seconds a new row shows **succeeded** with "Manual" under Started by and a result such as "4 scored, 1 skipped (no quote)".
- [ ] Two older rows with status **failed** are expected: "No response from workflow engine" (the Phase 1 connection incident) and "1 product(s) could not be scored" (created while testing failure handling). Click **Retry** on one of them. **Expected:** its status changes to **succeeded**, attempts becomes 2, and the red error text goes away. Retry the other one too.
- [ ] Click **Refresh**. **Expected:** the list reloads without errors.
- [ ] Rows labelled "Schedule" under Started by are the scheduled runs. **Follow-up reminders** runs every 15 minutes and only appears in the history when something was due; it has no **Run now** button ("Runs automatically").

## 9b. Leads and CRM (Phase 3)

- [ ] Open **Leads**. **Expected:** 7 demo leads with source, a consent badge (Consent granted, Consent unknown, Consent requested, Opted out), a stage badge, owner, and a next follow-up date. Overdue dates are red with "(overdue)".
- [ ] Use the **Stage**, **Source**, **Owner** menus and **Search** (type `priya`). **Expected:** the list narrows. Type `zzzzzz`: "No leads match these filters."
- [ ] Click **Capture lead**. Name `Copy of Sara`, phone `+971 50 111 0001`, press Tab. **Expected:** a yellow "Possible duplicate" box naming Sara Al Mansoori with a link. Click **Save lead**: red error "A lead with the same phone already exists".
- [ ] Clear the phone, type email `SARA.M@example.com` and press Tab. **Expected:** the warning now says the same **email** (case does not matter).
- [ ] Change to name `Manual Test Lead`, email `manual.test@example.com`, phone `0508881111`, source **Event**, consent **Granted**, then **Save lead**. **Expected:** "Manual Test Lead added." and 8 rows.
- [ ] Open **Sara Al Mansoori**. In **Pipeline** choose **Lost** and click **Move stage** with no reason. **Expected:** error "Say why the lead was lost". Enter a reason, move again, then move her back to **Qualified**. **Expected:** green messages and the History at the bottom lists each change with your name.
- [ ] In **Messaging consent** choose **Withdrawn (opted out)** and **Save consent**. **Expected:** badge "Opted out". Set it back to **Granted** and save.
- [ ] **Edit details**, change the source detail, **Save details**; also try **Cancel**. Add a **note**. **Expected:** both appear.
- [ ] Under **Follow-ups and tasks** add "Send the quote", type **Follow-up**, a date tomorrow, click **Add**. **Expected:** "Follow-up scheduled." Click **Mark done**: it disappears.
- [ ] Open **Follow-ups** (under Sales & Orders). **Expected:** open follow-ups with due dates, overdue in red, a **Reminder** column (Sent or Not yet). **Mark done** and **Cancel** work. **Show: Completed** lists the done ones. **Only mine** filters.
- [ ] **Overview:** the **Leads and inbox** card shows counts; the **Follow-ups overdue** count (and a *Next actions* item when it ranks high enough) links to Follow-ups; the **Reminders** card lists follow-up reminders created by n8n (**Mark read** and **Mark all read** work).

## 9c. Inbox (Phase 3, demo mode)

- [ ] Open **Inbox**. **Expected:** a yellow **DEMO MODE** banner saying nothing is sent to a real customer. Conversations are listed with the one that **Needs a person** first (Omar Khalid).
- [ ] Open **Sara Al Mansoori**. **Expected:** the message history, her lead and a "Consent granted" badge. Click **Generate reply draft**. **Expected:** a draft quoting **AED 79.00 (VAT included)**, a "Facts this draft is based on" table showing the product name and price with the database field they came from, and a note that the product is not yet approved for sale.
- [ ] **Nothing has been sent yet.** In the draft box type `Special offer: the lamp is AED 49.00 today!` and click **Approve and send (simulated)**. **Expected:** red "…not a current catalogue price". Restore a correct text (for example `Hi Sara, the desk lamp is AED 79.00 including VAT.`) and click **Approve and send (simulated)**. **Expected:** "Approved and sent (simulated)." and a green bubble marked **Simulated**.
- [ ] Open **Omar Khalid** (asks about stock and delivery). **Expected:** "Needs a person". Click **Generate reply draft**. **Expected:** "This is a holding reply" and "None. The draft states no product facts or prices." Click **Take over**: "Handled by Demo Owner". Click **Return to assistant**. Click **Reject draft**.
- [ ] Set **Show** to **All** and open **John Miller**. **Expected:** "This customer has opted out"; the write-your-own-reply box is disabled; generating a draft shows **Approve** greyed out.
- [ ] Open **Unknown Visitor** and click **Create lead**. **Expected:** "Lead created and linked." with a "Lead: Unknown Visitor" link (consent stays unknown).
- [ ] Write your own reply `Hello! Yes, we have it.` and send. **Expected:** sent (simulated). Write `It costs AED 5.00 only` and send. **Expected:** refused because it is not a catalogue price.
- [ ] Under **Simulate the customer replying (demo)** type `how much is the dash camera?`, click **Simulate customer message**, then **Generate reply draft**. **Expected:** it quotes **AED 149.00**.
- [ ] Click **Simulate a new customer (demo)**, enter a name, phone `0509990042` and a message, **Start conversation**. **Expected:** it opens. In **Ask a person to take this over** type `VIP customer` and click **Hand to a person**. Then **Close**, **Reopen**, and **Show history**. **Expected:** every action listed with who did it and when.
- [ ] As **viewer@nexa.demo**: Leads has no **Capture lead**; the inbox is readable but has no draft, send, take-over or close buttons; Follow-ups has no **Mark done**.
- [ ] As **owner@other.demo**: Leads shows only "Other Store Customer" and the Inbox is empty.

## 9d. Marketing and Meta Ads (Phase 4, demo mode)

Create extra test users first if you want to test roles: `npm run db:add-user -- ops@nexa.demo operator nexa-demo-store` and `npm run db:add-user -- admin@nexa.demo admin nexa-demo-store` (password = `SEED_PASSWORD`).

- [ ] **Campaigns** (sidebar): a yellow DEMO MODE banner says nothing is published and no money is spent. Four demo campaigns: Active (simulated), Pending approval, Draft, Completed. The active one shows a simulated spend bar with "% of cap" and a SIMULATED badge. Filters by status, objective and search work.
- [ ] **Overview**: a **Marketing** card with a SIMULATED badge, and an alert "1 campaign(s) are waiting for approval".
- [ ] Click **Plan a campaign**. Choose **Rechargeable LED Desk Lamp**, objective **Sales**, click **Generate plan**. **Expected:** "Rule-based planner (not an AI language model)"; the catalogue price **AED 79.00**; break-even CPA and margin from the product economics; red/yellow **risk warnings** (the estimated CPA is above break-even for this product); an audience proposal "not Meta audience data"; a budget recommendation with its reasoning; ad copy variations (each with what it is based on); creative briefs; **Assumptions**; **Missing information** (stock, delivery coverage, no Meta data).
- [ ] Tick or untick variants, change the name, click **Create draft campaign**. **Expected:** the campaign opens as **Draft**, **Version 1**, with DEMO MODE badges.
- [ ] **Claim check:** click **Edit creative**, change the text to `Get 20% off today with free delivery!`, **Save creative**. **Expected:** red "Blocks approval" lines for the discount and delivery claims. Click **Submit for approval**: refused with the reasons. Put back `Rechargeable LED Desk Lamp for AED 79.00 (VAT included).` and save. **Expected:** "Claim check: every price and claim is supported by the catalogue."
- [ ] Click **Submit for approval**. **Expected:** status **Pending approval**. Because the campaign has a high-severity risk, **Approve campaign** is greyed out until you tick "I have read these risks and accept them". Click **Approve campaign**. **Expected:** status **Approved**; the **Approvals** table shows your name, the time, the approved budget and version, and "Risks acknowledged".
- [ ] **Approval is withdrawn by changes:** click **Edit campaign**, change the daily budget (for example to 95), **Save changes**. **Expected:** status back to **Draft**, the version number goes up, the approval shows **Withdrawn** with the reason "dailyBudgetAed changed". Submit and approve again.
- [ ] Click **Activate (simulated)** and accept the prompt. **Expected:** **Active (simulated)**; a note "Demo id: mock-campaign-..."; the approval shows **Used to activate**; there is **no second activate button**; budget, audience and creatives are locked ("Pause it to change them"). **Edit campaign** shows the budget fields greyed out.
- [ ] **Pause**, then **Resume**. **Expected:** the status history lists Activated (simulated), Paused, Resumed with your name.
- [ ] Open **Desk Lamp - Spring Test (demo)**. **Expected:** a **Performance** card with SIMULATED badges everywhere: spend, impressions, clicks, orders, CPA and ROAS, and a daily table where every row says SIMULATED.
- [ ] **Ad performance** (sidebar): a SIMULATED banner, totals and a per-campaign table with a cap-used bar; **Period** changes the headings. **Spend limits** card: click **Edit limits**, set the maximum daily budget per campaign to `50`, **Save limits**. Open **Water Bottle - Awareness (demo)**, **Edit campaign**, set the daily budget to `70` and the cap to `980`, **Save changes**. **Expected:** red "Budget refused... above the limit of AED 50.00". Restore the limit to `500`.
- [ ] **Meta Ads connection** card: DEMO MODE, provider "mock", the five required settings (`META_APP_ID`, `META_APP_SECRET`, `META_ACCESS_TOKEN`, `META_AD_ACCOUNT_ID`, `META_PAGE_ID`) each marked "(missing)", and the statement that this build cannot publish to Meta or spend money.
- [ ] **Audiences** (sidebar): create `Gym Audience` (ages 20 to 40), edit it, archive it, tick **Show archived**, restore it.
- [ ] **Budget alert (automatic):** the **Reminders** card on the Overview shows (it was already created during live verification, because the seeded campaign sits just under its 80% threshold; a new demo database would create it at the first hourly run) "Budget alert: Desk Lamp - Spring Test (demo) has used 80% of its cap (simulated)". It appears once only. **Automation** lists "Simulated campaign metrics" as running automatically.
- [ ] As **ops@nexa.demo** (operator): open **Massager Gifting (demo)**. **Expected:** "Waiting for an admin or owner to approve" and no Approve button. As **viewer@nexa.demo**: no Plan button, no edit, approve, submit or activate buttons anywhere. As **owner@other.demo**: no campaigns, audiences or performance.

## 9e. Orders and operations (Phase 5, demo mode)

Role tests need `ops@nexa.demo` (operator) and `admin@nexa.demo` (admin): `npm run db:add-user -- ops@nexa.demo operator nexa-demo-store` (password = `SEED_PASSWORD`).

- [ ] **Orders** (sidebar): a yellow DEMO MODE banner. About 11 demo orders (all customers end in "(demo)") covering Draft, Confirmed, Processing, Ready to ship, Shipped, Delivered, Cancelled and Return/refund requested. Status filter **Draft** shows 2. Search `Layla`, `NX-1001` and a phone such as `0501234005` each find the right order. A nonsense search shows "No orders match these filters."
- [ ] **New order:** click **New order**. Customer `Test Buyer`, phone `050 765 4321`, address `Villa 9, Street 4, Al Barsha`. Choose **Rechargeable LED Desk Lamp**, quantity 2 (a line under the product shows the price and "N available"), discount `10`, delivery `15`. **Expected:** the preview total is **AED 163.00**. **Create draft order.** **Expected:** the order opens as **Draft** with the same total and the note that item prices are copied when the order is made.
- [ ] **Edit draft:** click **Edit draft**, change the quantity to 3, **Save draft**. **Expected:** total **AED 242.00**. (Prices always come from the catalogue; there is no price field to type into.)
- [ ] **Confirm:** click **Confirm order (reserves stock)**. **Expected:** status **Confirmed**. Open **Inventory**: the lamp's **Reserved** is 3 higher and **Available** 3 lower. Back on the order click **Confirm** is gone. Type a reason in "Cancel this order" and click **Cancel order**. **Expected:** Cancelled, and the lamp's reserved number returns to where it was.
- [ ] **Not enough stock:** create an order for **Mini Dash Camera** (the form says "no stock available"). **Confirm** it. **Expected:** a red message "Not enough stock for "Mini Dash Camera": 0 available, 1 needed" and the order stays Draft. Cancel it.
- [ ] **Full lifecycle:** create an order for the **Insulated Steel Water Bottle**. Click **Confirm...**, **Start processing**, **Mark packed (ready to ship)** (a Shipment card appears: Packed), **Ship (books the demo carrier)**. **Expected:** the Shipment card shows a tracking number starting **MOCK-**, the **SIMULATED** badge, "This is a demo booking" and an expected delivery date 3 days away. Click **Simulate: out for delivery**, then **Simulate: delivered**. **Expected:** status **Delivered**.
- [ ] **Payment and return:** click **Mark as paid**. In **Request a return** pick a reason and click **Request return**. **Expected:** "Return requested. An admin must approve it. No refund has been made." and the order shows **Return/refund requested**.
- [ ] **Customer view:** click **Preview what the customer sees**. **Expected:** items, totals, delivery address and the tracking line marked as demo. No internal notes, costs or margins appear anywhere in it.
- [ ] **Delivery exception:** open **Fulfilment**. A shipment shows **DELAYED** (red row). Open the order for **Fatima Noor (demo)**. **Expected:** a red "Delivery exception: Customer unavailable". Type how it was resolved and click **Resolve exception** (back to In transit). Record a new exception ("Address problem") and see it appear.
- [ ] **Fulfilment** lists To process, Processing, Ready to ship and In transit, with the delay count at the top.
- [ ] **Inventory:** the Mini Dash Camera shows **Out of stock** and the Neck and Shoulder Massager **Low stock**. Tick **Low or out of stock only**. Click **Adjust / history** on the camera, enter `-5` with a reason and **Save stock change**. **Expected:** "Stock cannot go below zero". Enter `6` with reason "Delivery from supplier" and save. **Expected:** "stock updated", the status changes to OK, and the movement appears under **Recent movements** with your name.
- [ ] **Returns** (sidebar): DEMO MODE banner; one return **Requested** and one **Refund simulated** with a SIMULATED badge. Sign in as `ops@nexa.demo` and open a return: **Expected:** "Only an admin or owner can approve, reject, refund or complete a return" and no such buttons. Sign in as the owner, open a Requested return, click **Approve return** ("No refund has been made yet"), **Process refund (simulated)** ("...SIMULATED. No real money moved."), then **Complete return**. **Expected:** the order becomes **Returned** (check its page). A refund cannot be processed twice and shows one reference.
- [ ] **Complaints** (Returns page, Complaints tab): three complaints. Open **Delivery took much longer than promised**: **Start investigating**; **Mark resolved** stays greyed out until you type a resolution; resolve it, add a note, then **Close** (admin or owner only).
- [ ] **Orders > Import demo store orders:** "2 sample order(s) imported as drafts, 0 already imported". Click again: "0 ... 2 already imported". Those two rows say "demo store sample".
- [ ] **Operations** (sidebar): DEMO MODE banner; tiles for orders waiting, out of stock, low on stock, delayed shipments, delivery exceptions, returns awaiting a decision and unresolved complaints; the written rules (24h, 48h, 3 days); an **Integrations** card with shipping, payment and store each "DEMO MODE" and the settings they would need (`CARRIER_API_KEY`, `PAYMENT_SECRET_KEY`, `STORE_ACCESS_TOKEN`); a **Daily summaries** table that fills after 18:00 Dubai time.
- [ ] **Automation centre:** "Operations alerts" and "Daily operations summary" are listed as "Runs automatically". After the first 30-minute tick the Overview **Reminders** card shows alerts such as "Low stock: Neck and Shoulder Massager" or "Delayed shipment: NX-...". Clicking one opens the right page. They are never repeated.
- [ ] **Roles:** as **viewer@nexa.demo**: Orders has no **New order** or **Import** button; an order page has no action buttons, no Mark as paid, no return or complaint forms; Inventory has no Adjust. As **owner@other.demo**: Orders, Inventory, Returns, Complaints and Fulfilment are empty, and none of the demo customers appear.

## 9f. New screens (redesign)

- [ ] **Product page:** a *This product's journey* strip with that product's own six stages; **Shortlist product** (for an idea) and **Start supplier validation** / **Verify a supplier quote** (jumps to the quotation section). The header shows the catalogue price tagged **CATALOGUE PRICE**.
- [ ] **Suppliers & Costs > Quote comparison:** every quotation with a **basis** tag (Verified quotation, Estimated quotation, Assumption), unit cost and currency, MOQ, **shipping** (estimated, or *Not entered* in amber), **landed cost**, margin, break-even CPA, lead time, quote date and **Verification** (VERIFIED or UNVERIFIED). Sort by any column heading. A quotation with shipping not entered is never marked "Lowest for this product". Filter by product or supplier. **Record a quotation** opens a dialog (Save stays disabled until a product, supplier and price are chosen; Escape closes it).
- [ ] **Marketing Studio > Approvals:** campaigns waiting for approval (budget, who submitted, risk count, copy check) with **Review and decide**; approved campaigns that still need activating.
- [ ] **Marketing Studio > Content & Creatives:** each ad creative with its text, a **Claims supported / Blocks approval** tag, **Not published**, and **Simulated campaign** where relevant. **Open to edit** goes to the campaign.
- [ ] **Marketing Studio > SEO & Keywords:** says keyword data is not available, why, and what would be needed. No numbers are invented.
- [ ] **Marketing Studio > Social Calendar:** a real month calendar with previous and next month and **Today**; a notice that no social account is connected and nothing can be scheduled or published.
- [ ] **Sales & Orders > Sales report:** **Real** orders and revenue and **Demo / test** orders in separate figures; a daily revenue chart (real in violet, demo in light violet); top real products; the **Attribution** panel says it is not available and why. **Period** changes the range.
- [ ] **Automation & Integrations > Integrations:** seven providers. Only **n8n** can show *Connected*; WhatsApp, Meta Ads, Shipping, Payment, Store and AI show *Demo mode* with "Still needed" credential **names** (never values), last success (marked *Simulated job* for demo providers), last error and instructions. As admin or owner click **Test connection** on n8n: a toast says the connection works. On Meta Ads: a toast says it is not connected and nothing external was contacted.
- [ ] **Confirmation dialog:** on Products, click **Archive** on a product. **Expected:** a dialog "Archive ...?" with **Cancel** and **Yes, archive**; Escape cancels and nothing changes.
- [ ] **Workspace switcher:** (needs a user in two workspaces, for example `npm run db:add-user -- multi@nexa.demo owner nexa-demo-store` then `... viewer other-client-co`.) The sidebar shows a workspace dropdown; switching reloads every page for the other workspace and the role changes with it.

## 10. Settings

- [ ] **Business profile**, **Members** (owner and viewer) and **Integrations** (with DEMO MODE badges) are shown. The page states it is read-only for now.

## 11. Viewer role

- [ ] Click **Sign out**, sign in as `viewer@nexa.demo`.
- [ ] **Products:** there is no **Add product**, no **Import quotes (CSV)**, no **Edit**, no **Archive**.
- [ ] **Orders, Inventory, Returns:** readable, but no **New order**, **Import demo store orders**, **Adjust / history**, status buttons, return or complaint forms.
- [ ] **Automation:** shows "Admin role required" instead of **Run now**.
- [ ] Open `http://localhost:5173/products/import` directly. **Expected:** "Your role cannot import quotes."

## 12. Another client

- [ ] Sign out, sign in as `owner@other.demo`.
- [ ] **Products** shows only "Other Client Secret Product". None of the demo products appear. **Suppliers** shows "No suppliers yet." **Orders** shows "No orders yet.", **Returns** "No returns yet.", and no demo customer, stock or complaint appears anywhere.

## 13. Phone width

- [ ] Sign in as owner. Make the browser window narrow (about 400 pixels) or press F12 then the device toolbar. **Expected:** the sidebar becomes a drawer opened from the menu button, only the current page name shows in the breadcrumb, tables scroll sideways inside their box, and the page itself never scrolls sideways. Check Overview, Product Discovery, Quote comparison, Orders and Integrations.

## 14. Sign out

- [ ] Click **Sign out**. **Expected:** the sign-in page returns. Refreshing the page does not sign you back in.

---

**Report back** with any box you could not tick, what you saw instead, and the page address.
