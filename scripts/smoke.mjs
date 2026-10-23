// End-to-end smoke test against the RUNNING stack: web proxy (optional), API, PostgreSQL and n8n.
// Usage: node scripts/smoke.mjs   (env: API_URL, SEED_PASSWORD)
const API = process.env.API_URL ?? 'http://localhost:4000';
const PASSWORD = process.env.SEED_PASSWORD ?? 'ChangeMe-Demo-123';
let failures = 0;

const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures += 1;
};

async function call(path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

const login = async (email) => (await call('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } })).json.token;

const health = await call('/api/health');
check('API reachable and database up', health.status === 200 && health.json.database === 'up');
check('n8n reachable', health.json.n8n === 'up', 'start it with: npm run n8n:start');
if (failures) process.exit(1);

const token = await login('owner@nexa.demo');
check('owner can sign in', Boolean(token));
const me = await call('/api/me', { token });
const ws = me.json.workspaces?.[0]?.id;
check('workspace membership returned', Boolean(ws));

const products = await call(`/api/w/${ws}/products`, { token });
check('product catalogue loads', products.status === 200 && products.json.products.length >= 5, `${products.json.products?.length} products`);

const led = products.json.products.find((p) => p.sku === 'NX-LED-001');
const econ = await call(`/api/w/${ws}/products/${led.id}/economics`, { token });
check('economics calculated with score and caveats', econ.status === 200 && econ.json.costs.landedCostAed > 0 && econ.json.score.caveats.length > 0,
  `landed AED ${econ.json.costs?.landedCostAed}, score ${econ.json.score?.total}`);

const key = `smoke-${Date.now()}`;
const trig = await call(`/api/w/${ws}/automation/workflows/product-rescore/run`, { method: 'POST', token, headers: { 'idempotency-key': key } });
check('workflow triggered through API to n8n', trig.status === 202 && trig.json.run.status === 'running', trig.json.run?.error ?? '');

let run = trig.json.run;
for (let i = 0; i < 30 && run && run.status === 'running'; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const list = await call(`/api/w/${ws}/automation/workflows`, { token });
  run = list.json.runs.find((r) => r.id === trig.json.run.id);
}
check('n8n called back and the run succeeded', run?.status === 'succeeded', `status=${run?.status} ${run?.error ?? ''}`);
check('rescoring stored scores', (run?.result?.scored ?? 0) >= 4, `${run?.result?.scored} scored`);

const again = await call(`/api/w/${ws}/automation/workflows/product-rescore/run`, { method: 'POST', token, headers: { 'idempotency-key': key } });
check('same idempotency key is not re-run', again.status === 200 && again.json.reused === true);

const after = await call(`/api/w/${ws}/products`, { token });
check('products now carry saved scores', after.json.products.filter((p) => p.latestScore).length >= 4);

// ---- Phase 3: leads, inbox, reply drafts, reminders (read-only except one draft that is rejected, never sent) ----
const leads = await call(`/api/w/${ws}/leads`, { token });
check('leads load with consent and stage', leads.status === 200 && leads.json.leads.length >= 7 && leads.json.leads.every((l) => l.consentStatus && l.stage), `${leads.json.leads?.length} leads`);

const sara = leads.json.leads.find((l) => l.name === 'Sara Al Mansoori');
const dup = await call(`/api/w/${ws}/leads`, { method: 'POST', token, body: { name: 'Smoke Copy', phone: sara.phone.replace(/\s/g, '') } });
check('duplicate phone is refused with the matching lead named', dup.status === 409 && dup.json.details?.duplicates?.[0]?.id === sara.id);

const convs = await call(`/api/w/${ws}/conversations?status=all`, { token });
const saraConv = convs.json.conversations.find((c) => c.customerName === 'Sara Al Mansoori');
check('inbox lists conversations in demo mode', convs.status === 200 && convs.json.conversations.length >= 5 && convs.json.conversations.every((c) => c.demoMode));

const lampPrice = (await call(`/api/w/${ws}/products`, { token })).json.products.find((p) => p.sku === 'NX-LED-001').sellingPriceAed;
const before = (await call(`/api/w/${ws}/conversations/${saraConv.id}`, { token })).json.messages.filter((m) => m.direction === 'outbound').length;
const draft = await call(`/api/w/${ws}/conversations/${saraConv.id}/draft`, { method: 'POST', token });
check('reply draft quotes the real database price', draft.status === 201 && draft.json.body.includes(`AED ${lampPrice.toFixed(2)}`), draft.json.body?.slice(0, 60));
check('draft lists its grounding facts and is pending approval', draft.json.grounding?.some((g) => g.type === 'product_price' && g.value === lampPrice) && draft.json.status === 'pending_approval');
const outboundAfter = (await call(`/api/w/${ws}/conversations/${saraConv.id}`, { token })).json.messages.filter((m) => m.direction === 'outbound').length;
check('nothing is sent until a person approves', outboundAfter === before);
await call(`/api/w/${ws}/drafts/${draft.json.id}/reject`, { method: 'POST', token }); // leave no pending draft behind

const notifs = await call(`/api/w/${ws}/notifications`, { token });
check('n8n follow-up reminders reached the person responsible', notifs.status === 200 && notifs.json.notifications.some((n) => n.title.startsWith('Follow-up due:')), `${notifs.json.notifications?.length} reminder(s)`);

// ---- Phase 4: marketing (read-only, plus refusals that change nothing) ----
const viewerToken = await login('viewer@nexa.demo');
const camps = await call(`/api/w/${ws}/campaigns`, { token });
check('campaigns load and every one is demo mode', camps.status === 200 && camps.json.campaigns.length >= 4 && camps.json.campaigns.every((c) => c.demoMode === true && c.provider === 'mock'), `${camps.json.campaigns?.length} campaigns`);

const providerInfo = await call(`/api/w/${ws}/marketing/provider`, { token });
check('Meta provider is in demo mode and cannot publish in this build', providerInfo.json.mode === 'mock' && providerInfo.json.live.enabledInThisBuild === false && providerInfo.json.planner.isLanguageModel === false);

const plan = await call(`/api/w/${ws}/marketing/plan`, { method: 'POST', token, body: { productId: led.id, objective: 'sales' } });
check('planner proposes copy grounded in the real catalogue price and says it is rule-based',
  plan.status === 200 && plan.json.plan.copyVariants.every((v) => v.primaryText.includes(`AED ${led.sellingPriceAed.toFixed(2)}`)) && plan.json.plan.isLanguageModel === false,
  plan.json.plan?.label);

const activeCamp = camps.json.campaigns.find((c) => c.status === 'active');
const metrics = await call(`/api/w/${ws}/campaigns/${activeCamp.id}/metrics?days=30`, { token });
check('metrics are labelled simulated, with no live data', metrics.json.source === 'simulated' && metrics.json.live === null && metrics.json.rows.length > 0 && metrics.json.rows.every((r) => r.source === 'simulated'), `${metrics.json.rows?.length} day rows`);
const report = await call(`/api/w/${ws}/marketing/report`, { token });
check('performance report is labelled simulated', report.status === 200 && report.json.source === 'simulated' && report.json.notice.includes('SIMULATED'));

const pending = camps.json.campaigns.find((c) => c.status === 'pending_approval');
const viewerApprove = await call(`/api/w/${ws}/campaigns/${pending.id}/approve`, { method: 'POST', token: viewerToken, body: {} });
check('a viewer cannot approve spending', viewerApprove.status === 403);
const draftCamp = camps.json.campaigns.find((c) => c.status === 'draft');
const activateDraft = await call(`/api/w/${ws}/campaigns/${draftCamp.id}/activate`, { method: 'POST', token });
check('a draft cannot be activated without approval', activateDraft.status === 409 && activateDraft.json.error === 'not_approved');
const overCap = await call(`/api/w/${ws}/campaigns`, { method: 'POST', token, body: {
  name: 'Smoke over cap', objective: 'sales', productId: led.id, dailyBudgetAed: 100000, totalBudgetCapAed: 200000, startDate: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10), endDate: new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10) } });
check('a budget above the workspace limit is refused by the server', overCap.status === 422 && overCap.json.error === 'budget_limit');
const wfs = await call(`/api/w/${ws}/automation/workflows`, { token });
check('n8n metrics schedule has run for this workspace', wfs.json.runs.some((r) => r.workflowKey === 'campaign-metrics' && r.status === 'succeeded'), 'campaign-metrics run');


// ---- Phase 5: orders and operations --------------------------------------------------------------------------------
const opsSummary = await call(`/api/w/${ws}/operations/summary`, { token });
check('operations summary loads with real counts', opsSummary.status === 200 && opsSummary.json.orders.open > 0 && opsSummary.json.inventory.tracked >= 5, `${opsSummary.json.orders?.open} open orders`);
const opsProviders = await call(`/api/w/${ws}/operations/providers`, { token });
check('shipping, payment and store are all in demo mode and live is not enabled', opsProviders.json.providers?.length === 3 && opsProviders.json.providers.every((p) => p.demoMode && !p.liveEnabledInThisBuild && p.missingCredentials.length > 0));
const stockList = await call(`/api/w/${ws}/inventory`, { token });
const lowSku = (sku) => stockList.json.items.find((i) => i.sku === sku);
check('demo inventory shows a low-stock and an out-of-stock product', lowSku('NX-MSG-003')?.lowStock === true && lowSku('NX-CAM-005')?.outOfStock === true);
const demoOrders = await call(`/api/w/${ws}/orders?limit=100`, { token });
const statusCounts = await Promise.all(['draft', 'confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered', 'cancelled', 'return_requested'].map(async (st) => (await call(`/api/w/${ws}/orders?status=${st}&limit=1`, { token })).json.total));
check('demo orders cover the lifecycle and are marked demo', demoOrders.json.orders.length > 0 && demoOrders.json.orders.every((o) => o.customer.name.includes('(demo)')) && statusCounts.every((n) => n > 0), `status counts ${statusCounts.join('/')}`);
const fulfil = await call(`/api/w/${ws}/fulfilment`, { token });
check('fulfilment shows a delayed shipment', fulfil.json.delayedCount >= 1 && fulfil.json.inTransit.every((o) => o.shipment.simulated === true));

// A dedicated product keeps repeated smoke runs from draining the demo stock.
let smokeProd = products.json.products.find((p) => p.sku === 'SMOKE-ORD-1');
if (!smokeProd) smokeProd = (await call(`/api/w/${ws}/products`, { method: 'POST', token, body: { sku: 'SMOKE-ORD-1', name: 'Smoke Test Item', sellingPriceAed: 50, description: 'Created by the smoke test' } })).json;
const smokeId = smokeProd.id;
const smokeStock = async () => (await call(`/api/w/${ws}/inventory?q=SMOKE-ORD-1`, { token })).json.items[0];
await call(`/api/w/${ws}/inventory/${smokeId}/adjust`, { method: 'POST', token, body: { delta: 12, reason: 'Smoke test top-up' } });
const mkOrder = (qty, extra = {}) => call(`/api/w/${ws}/orders`, { method: 'POST', token, body: { customerName: 'Smoke Test (demo)', customerPhone: '050 000 1111', deliveryAddress: 'Smoke test address, Dubai', deliveryEmirate: 'Dubai', items: [{ productId: smokeId, quantity: qty, unitPriceAed: 0.01 }], deliveryChargeAed: 10, ...extra } });
const move = (id, to, reason) => call(`/api/w/${ws}/orders/${id}/transition`, { method: 'POST', token, body: { to, reason } });

const o1 = await mkOrder(2, { notes: 'INTERNAL smoke note' });
check('order totals are computed by the server and a client price is ignored', o1.status === 201 && o1.json.order.totalAed === 110 && o1.json.items[0].unitPriceAed === 50, `total ${o1.json.order?.totalAed}`);
check('an invalid status jump is refused', (await move(o1.json.order.id, 'shipped')).status === 409);
const before5 = await smokeStock();
const c1 = await move(o1.json.order.id, 'confirmed');
const mid = await smokeStock();
check('confirming reserves stock, and repeating it does not reserve twice', c1.status === 200 && mid.reserved === before5.reserved + 2 && (await move(o1.json.order.id, 'confirmed')).json.unchanged === true && (await smokeStock()).reserved === mid.reserved);
const big = await mkOrder(mid.available + 5);
const bigConfirm = await move(big.json.order.id, 'confirmed');
check('an order larger than the available stock is refused and reserves nothing', bigConfirm.status === 409 && bigConfirm.json.error === 'insufficient_stock' && (await smokeStock()).reserved === mid.reserved);
const cancelled = await move(o1.json.order.id, 'cancelled', 'Smoke test cancellation');
check('cancelling releases the reservation', cancelled.status === 200 && (await smokeStock()).reserved === before5.reserved && (await smokeStock()).onHand === before5.onHand);

// Concurrency: more orders than units, all confirmed at the same moment.
const room = (await smokeStock()).available;
const racers = await Promise.all(Array.from({ length: room + 3 }, () => mkOrder(1)));
const raced = await Promise.all(racers.map((r) => move(r.json.order.id, 'confirmed')));
const wins = raced.filter((r) => r.status === 200).length;
const after5 = await smokeStock();
check('simultaneous orders never oversell', wins === room && after5.reserved <= after5.onHand && after5.available === 0, `${wins} of ${racers.length} confirmed with ${room} available`);
await Promise.all(racers.map((r, i) => (raced[i].status === 200 ? move(r.json.order.id, 'cancelled', 'Smoke race cleanup') : move(r.json.order.id, 'cancelled', 'Smoke race cleanup'))));
check('cleaning up released every reservation', (await smokeStock()).reserved === before5.reserved);

// Full lifecycle, then a return with a simulated refund.
const o2 = await mkOrder(1, { discountAed: 5 });
const id2 = o2.json.order.id;
for (const st of ['confirmed', 'processing', 'ready_to_ship']) await move(id2, st);
const shipped = await move(id2, 'shipped');
check('shipping books the DEMO carrier: tracking is MOCK- and simulated', shipped.status === 200 && shipped.json.shipment.trackingNumber.startsWith('MOCK-') && shipped.json.shipment.simulated === true);
check('shipping deducted the stock once and a repeat does not deduct again', (await smokeStock()).onHand === before5.onHand - 1 && (await move(id2, 'shipped')).json.unchanged === true && (await smokeStock()).onHand === before5.onHand - 1);
const delivered = await call(`/api/w/${ws}/orders/${id2}/shipment/simulate`, { method: 'POST', token, body: { event: 'delivered' } });
check('a simulated carrier event delivers the order', delivered.status === 200 && delivered.json.order.status === 'delivered');
await call(`/api/w/${ws}/products/${smokeId}`, { method: 'PATCH', token, body: { sellingPriceAed: 75 } });
const snap = await call(`/api/w/${ws}/orders/${id2}`, { token });
check('the order keeps its historical price after the catalogue price changes', snap.json.items[0].unitPriceAed === 50 && snap.json.order.totalAed === 55);
await call(`/api/w/${ws}/products/${smokeId}`, { method: 'PATCH', token, body: { sellingPriceAed: 50 } });
const cview = await call(`/api/w/${ws}/orders/${id2}/customer-view`, { token: viewerToken });
const cjson = JSON.stringify(cview.json).toLowerCase();
check('the customer view exposes no cost, margin or internal note', cview.status === 200 && !['internal', 'cost', 'margin', 'supplier', 'profit'].some((w) => cjson.includes(w)) && cview.json.tracking.simulated === true);

await call(`/api/w/${ws}/orders/${id2}/payment`, { method: 'POST', token, body: { status: 'paid', note: 'Smoke test' } });
const item2 = snap.json.items[0].id;
const ret = await call(`/api/w/${ws}/orders/${id2}/returns`, { method: 'POST', token, body: { reasonCode: 'damaged', items: [{ orderItemId: item2, quantity: 1 }] } });
check('a return can be requested on a delivered order', ret.status === 201 && ret.json.return.status === 'requested');
const rid = ret.json.return.id;
check('a viewer cannot approve a return, and the attempt is refused', (await call(`/api/w/${ws}/returns/${rid}/approve`, { method: 'POST', token: viewerToken, body: {} })).status === 403);
check('a refund cannot be processed before approval', (await call(`/api/w/${ws}/returns/${rid}/refund`, { method: 'POST', token })).status === 409);
await call(`/api/w/${ws}/returns/${rid}/approve`, { method: 'POST', token, body: { restock: true } });
const refunds = await Promise.all([1, 2, 3].map(() => call(`/api/w/${ws}/returns/${rid}/refund`, { method: 'POST', token })));
check('the refund is SIMULATED and processed exactly once, even when asked three times at once', refunds.every((r) => r.status === 200 && r.json.return.refund.simulated === true && r.json.return.stageNote.includes('SIMULATED')) && new Set(refunds.map((r) => r.json.return.refund.reference)).size === 1);
const completed = await call(`/api/w/${ws}/returns/${rid}/complete`, { method: 'POST', token, body: {} });
check('completing the return puts the goods back and marks the order returned', completed.json.return.status === 'completed' && (await call(`/api/w/${ws}/orders/${id2}`, { token })).json.order.status === 'returned' && (await smokeStock()).onHand === before5.onHand);

const cmp = await call(`/api/w/${ws}/complaints`, { method: 'POST', token, body: { subject: 'Smoke test complaint', description: 'Created by the smoke test', orderId: id2, severity: 'low' } });
const cmpNoRes = await call(`/api/w/${ws}/complaints/${cmp.json.complaint.id}`, { method: 'PATCH', token, body: { status: 'resolved' } });
const cmpRes = await call(`/api/w/${ws}/complaints/${cmp.json.complaint.id}`, { method: 'PATCH', token, body: { status: 'resolved', resolution: 'Closed by the smoke test' } });
check('a complaint cannot be resolved without a resolution', cmp.status === 201 && cmpNoRes.status === 400 && cmpRes.json.complaint.status === 'resolved');

const wfs2 = await call(`/api/w/${ws}/automation/workflows?limit=200`, { token });
check('n8n ops-alerts and daily-summary schedules have run for this workspace', wfs2.json.runs.some((r) => r.workflowKey === 'ops-alerts' && r.status === 'succeeded') && wfs2.json.runs.some((r) => r.workflowKey === 'ops-daily-summary' && r.status === 'succeeded'), 'ops-alerts + ops-daily-summary');
const opsNotes = await call(`/api/w/${ws}/notifications`, { token });
check('operations alerts reached the notification list with a link target', opsNotes.json.notifications.some((n) => n.kind === 'low_stock' && n.entityType === 'product') && opsNotes.json.notifications.some((n) => n.kind === 'delayed_shipment' && n.entityType === 'order'));
check('a viewer cannot create orders, adjust stock or log complaints', (await call(`/api/w/${ws}/orders`, { method: 'POST', token: viewerToken, body: {} })).status === 403
  && (await call(`/api/w/${ws}/inventory/${smokeId}/adjust`, { method: 'POST', token: viewerToken, body: { delta: 1, reason: 'viewer try' } })).status === 403
  && (await call(`/api/w/${ws}/complaints`, { method: 'POST', token: viewerToken, body: { subject: 'x y z', description: 'x y z' } })).status === 403);


// ---- redesign: workflow state, integrations health, quotes comparison, sales report -----------------------------------
const wfNow = await call(`/api/w/${ws}/workflow`, { token });
const STATES = ['not_started', 'in_progress', 'needs_attention', 'awaiting_approval', 'blocked', 'completed'];
check('workflow has six stages in order, each with a real state, a link and a summary', wfNow.status === 200 && wfNow.json.stages.length === 6
  && wfNow.json.stages.map((x) => x.key).join() === 'discovery,suppliers,economics,content,campaign,sales'
  && wfNow.json.stages.every((x) => STATES.includes(x.state) && x.href.startsWith('/') && x.summary.length > 0), wfNow.json.stages?.map((x) => `${x.key}:${x.state}`).join(' '));
const wfStage = (k) => wfNow.json.stages.find((x) => x.key === k);
check('the campaign stage waits for approval while a campaign is pending, and says Meta is simulated', wfStage('campaign').state === 'awaiting_approval' && wfNow.json.notes.join(' ').includes('Meta Ads is not connected'));
check('SEO and social can never be complete, and sales are never complete without attribution', wfStage('content').state !== 'completed' && wfStage('sales').state !== 'completed' && wfStage('content').missing.length > 0);
check('next actions are prioritised, capped, and each links to a real page', wfNow.json.nextActions.length > 0 && wfNow.json.nextActions.length <= 8 && wfNow.json.nextActions.every((a) => a.href.startsWith('/') && ['critical', 'warning', 'info'].includes(a.severity))
  && ['critical', 'warning', 'info'].indexOf(wfNow.json.nextActions[0].severity) <= ['critical', 'warning', 'info'].indexOf(wfNow.json.nextActions.at(-1).severity));
const wfProduct = await call(`/api/w/${ws}/products/${led.id}/workflow`, { token });
check('a product has its own workflow, computed from its own records', wfProduct.status === 200 && wfProduct.json.scope === 'product' && wfProduct.json.stages.length === 6);
const integrationsNow = await call(`/api/w/${ws}/integrations`, { token });
const ints = integrationsNow.json.integrations ?? [];
check('integrations: only n8n can be connected, every demo provider says so, and no secret value is present', ints.length === 7 && ints.filter((i) => i.connected).map((i) => i.provider).join() === 'n8n'
  && ints.filter((i) => i.provider !== 'n8n').every((i) => !i.connected && i.demo) && !JSON.stringify(ints).match(/sk_|shpat_|Bearer |password/i), ints.map((i) => `${i.provider}:${i.status}`).join(' '));
check('integrations list the credential names a real connection would need', ints.find((i) => i.provider === 'meta_ads').missingCredentials.includes('META_ACCESS_TOKEN') && ints.find((i) => i.provider === 'shipping').missingCredentials.includes('CARRIER_API_KEY'));
const testN8n = await call(`/api/w/${ws}/integrations/n8n/test`, { method: 'POST', token });
const testMeta = await call(`/api/w/${ws}/integrations/meta_ads/test`, { method: 'POST', token });
check('testing n8n really pings it; testing a demo provider says it is not connected and contacts nothing', testN8n.json.ok === true && testMeta.json.ok === false && ['demo', 'not_configured', 'not_enabled'].includes(testMeta.json.result), `${testN8n.json.result}, ${testMeta.json.result}`);
check('a viewer cannot run a connection test', (await call(`/api/w/${ws}/integrations/n8n/test`, { method: 'POST', token: viewerToken })).status === 403);
const quotesNow = await call(`/api/w/${ws}/quotes`, { token });
const qrows = quotesNow.json.quotes ?? [];
check('quote comparison has landed cost, margin and break-even for every quotation, and labels what each is based on', qrows.length >= 5 && qrows.every((q) => q.landedCostAed > 0 && typeof q.marginPct === 'number' && q.breakEvenCpaAed !== undefined && q.basis.length > 0 && ['verified', 'unverified'].includes(q.verification)));
const ledEcon = await call(`/api/w/${ws}/products/${led.id}/economics`, { token });
const ledQuotes = qrows.filter((q) => q.productId === led.id).sort((a, b) => a.landedCostAed - b.landedCostAed);
check('the comparison agrees with the product page economics (same landed cost for the cheapest quotation)', Math.abs(ledQuotes[0].landedCostAed - ledEcon.json.costs.landedCostAed) < 0.01, `${ledQuotes[0].landedCostAed} vs ${ledEcon.json.costs.landedCostAed}`);
const sr = await call(`/api/w/${ws}/sales/report?days=30`, { token });
check('sales report separates real from demo orders and declares attribution unavailable', sr.status === 200 && sr.json.series.length === 30 && sr.json.totals.demoOrders >= 11 && sr.json.attribution.available === false
  && sr.json.totals.orders >= 0 && !JSON.stringify(sr.json.byProduct).includes('(demo)'));
const prodList = await call(`/api/w/${ws}/products`, { token });
check('products list carries supplier status, economics and evidence freshness', prodList.json.products.every((x) => ['none', 'unverified', 'verified'].includes(x.supplierStatus) && 'economics' in x && 'latestEvidenceAt' in x)
  && prodList.json.products.some((x) => x.economics && typeof x.economics.marginPct === 'number'));

const otherToken = await login('owner@other.demo');
const otherWs = (await call('/api/me', { token: otherToken })).json.workspaces?.[0]?.id;
const leak = await call(`/api/w/${ws}/products`, { token: otherToken });
check('another client cannot read this workspace', leak.status === 404);
const leakLeads = await call(`/api/w/${ws}/leads`, { token: otherToken });
check('another client cannot read campaigns', (await call(`/api/w/${ws}/campaigns`, { token: otherToken })).status === 404 && (await call(`/api/w/${ws}/campaigns/${activeCamp.id}`, { token: otherToken })).status === 404);
check('another client cannot read the leads or inbox of this workspace', leakLeads.status === 404 && (await call(`/api/w/${ws}/conversations`, { token: otherToken })).status === 404);

check('another client cannot read the orders, stock, returns, complaints or operations of this workspace', (await Promise.all(['/orders', `/orders/${id2}`, '/inventory', '/returns', `/returns/${rid}`, '/complaints', '/fulfilment', '/operations/summary'].map((u) => call(`/api/w/${ws}${u}`, { token: otherToken })))).every((r) => r.status === 404));
check('another client cannot act on this workspace\'s order', (await call(`/api/w/${ws}/orders/${id2}/transition`, { method: 'POST', token: otherToken, body: { to: 'cancelled', reason: 'attack' } })).status === 404);

check('another client cannot read this workspace\'s workflow, integrations, quotes or sales report', (await Promise.all(['/workflow', `/products/${led.id}/workflow`, '/integrations', '/quotes', '/sales/report'].map((u) => call(`/api/w/${ws}${u}`, { token: otherToken })))).every((r) => r.status === 404));
check('another client sees an empty workflow of its own', (await call(`/api/w/${otherWs}/workflow`, { token: otherToken })).json.stages?.every((x) => x.state !== 'completed') === true);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll smoke checks passed');
process.exit(failures ? 1 : 0);
