import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupInsights, type InsightsFx } from './insightsFixtures.js';

let t: TestCtx;
let f: InsightsFx;

beforeAll(async () => { t = await createTestCtx(); f = await setupInsights(t); });
afterAll(() => t.close());

describe('GET /workflow: stage states from real data', () => {
  it('an empty workspace has six stages, none completed, with the exact titles and hrefs', async () => {
    const w = await f.fresh();
    const res = await w.workflow();
    expect(res.scope).toBe('workspace');
    expect(res.stages.map((s: { title: string }) => s.title)).toEqual([
      'Product Discovery', 'Supplier Validation', 'Product Economics', 'SEO & Social Preparation', 'Campaign Approval and Launch', 'Sales Measurement and Optimization']);
    expect(res.stages.map((s: { href: string }) => s.href)).toEqual(['/products', '/suppliers', '/products', '/marketing/content', '/campaigns', '/sales/report']);
    expect(res.stages.map((s: { state: string }) => s.state)).toEqual(['not_started', 'blocked', 'blocked', 'not_started', 'not_started', 'not_started']);
    expect(res.stages.every((s: { state: string }) => s.state !== 'completed')).toBe(true);
    expect(res.stages[0].summary).toBe('Add or import your first product');
    expect(res.stages[1].missing).toEqual(['Needs at least one product first']);
    expect(new Date(res.generatedAt).getTime()).not.toBeNaN();
    expect(res.notes).toContain('Demo and test records are excluded from the sales stage.');
  });

  it('discovery: product without evidence needs attention, evidence completes it with a real timestamp', async () => {
    const w = await f.fresh();
    const p = await w.product('D-1');
    expect(await w.stage('discovery')).toMatchObject({ state: 'needs_attention', missing: ['No demand or competition evidence recorded'], updatedAt: null });
    await w.evidence(p);
    const s = await w.stage('discovery');
    expect(s.state).toBe('completed');
    expect(Date.parse(s.updatedAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(s.evidence.some((e: { at: string | null }) => e.at === s.updatedAt)).toBe(true);
  });

  it('discovery ignores archived and rejected products', async () => {
    const w = await f.fresh();
    await w.product('R-1', 100, { status: 'rejected' });
    const arch = await w.product('A-1');
    await f.call('POST', w.api(`/products/${arch}/archive`), f.owner);
    expect((await w.stage('discovery')).state).toBe('not_started');
  });

  it('suppliers: a quote that is not verified is in progress, verified completes, never from a supplier alone', async () => {
    const w = await f.fresh();
    const p = await w.product('S-1');
    const sup = await w.supplier();
    expect((await w.stage('suppliers')).state).toBe('not_started'); // a supplier record alone is not a quote
    await w.quote(p, sup, { quality: 'estimate' });
    await w.quote(p, sup, { quality: 'assumption' });
    const mid = await w.stage('suppliers');
    expect(mid.state).toBe('in_progress');
    expect(mid.missing).toEqual(['No quote is marked verified; a listing alone is not verification']);
    await w.quote(p, sup, { quality: 'verified' });
    expect((await w.stage('suppliers')).state).toBe('completed');
  });

  it('economics: blocked, shipping zero needs attention, shipping without score in progress, with score completed', async () => {
    const w = await f.fresh();
    const p = await w.product('E-1');
    const sup = await w.supplier();
    expect(await w.stage('economics')).toMatchObject({ state: 'blocked', missing: ['Needs a supplier quote'] });
    await w.quote(p, sup, { quality: 'verified', intlShippingPerUnitAed: 0 });
    expect(await w.stage('economics')).toMatchObject({ state: 'needs_attention', missing: ['Shipping cost not entered: profitability is not fully validated'] });
    await w.score(p); // a score with zero shipping must NOT complete it
    expect((await w.stage('economics')).state).toBe('needs_attention');
    await w.quote(p, sup, { quality: 'estimate', intlShippingPerUnitAed: 4 });
    // shipping > 0 and a score snapshot already exist for the product
    expect((await w.stage('economics')).state).toBe('completed');

    const w2 = await f.fresh();
    const p2 = await w2.product('E-2');
    await w2.quote(p2, await w2.supplier(), { intlShippingPerUnitAed: 5 });
    expect(await w2.stage('economics')).toMatchObject({ state: 'in_progress', missing: ['Save a score snapshot'] });
    await w2.score(p2);
    expect((await w2.stage('economics')).state).toBe('completed');
  });

  it('economics: a score on a different product does not complete it', async () => {
    const w = await f.fresh();
    const a = await w.product('X-A');
    const b = await w.product('X-B');
    const sup = await w.supplier();
    await w.quote(a, sup, { intlShippingPerUnitAed: 5 });
    await w.quote(b, sup, { intlShippingPerUnitAed: 0 });
    await w.score(b);
    expect((await w.stage('economics')).state).toBe('in_progress');
  });

  it('content: never completed, in progress only when creatives exist, always carries the not-connected note', async () => {
    const w = await f.fresh();
    const p = await w.product('C-1');
    const none = await w.stage('content');
    expect(none.state).toBe('not_started');
    expect(none.missing).toEqual(['SEO keyword data and a social calendar are not connected in this version']);
    expect(none.summary).toContain('campaign plan');
    const c = await w.campaign(p, 'draft', 2);
    const some = await w.stage('content');
    expect(some.state).toBe('in_progress');
    expect(some.missing).toHaveLength(1);
    // creatives on a completed campaign no longer count
    await t.db.query(`UPDATE campaigns SET status = 'completed' WHERE id = $1`, [c]);
    expect((await w.stage('content')).state).toBe('not_started');
    // archived creatives do not count
    const c2 = await w.campaign(p, 'draft', 1);
    await t.db.query(`UPDATE creatives SET status = 'archived' WHERE campaign_id = $1`, [c2]);
    expect((await w.stage('content')).state).toBe('not_started');
  });

  it('campaign: not started, draft in progress, pending approval awaiting, active simulated needs attention', async () => {
    const w = await f.fresh();
    const p = await w.product('K-1');
    const empty = await w.stage('campaign');
    expect(empty.state).toBe('not_started');
    expect(empty.summary).toContain('Meta credentials');
    await w.campaign(p, 'draft');
    expect((await w.stage('campaign')).state).toBe('in_progress');
    await w.campaign(p, 'approved');
    expect((await w.stage('campaign')).state).toBe('in_progress');
    await w.campaign(p, 'active');
    const active = await w.stage('campaign');
    expect(active.state).toBe('needs_attention');
    expect(active.missing).toEqual(['Campaign is simulated: Meta Ads is not connected, nothing is published or spent']);
    await w.campaign(p, 'pending_approval');
    expect((await w.stage('campaign')).state).toBe('awaiting_approval');
  });

  it('campaign: paused in demo mode needs attention; live meta mode with an active campaign is the only completed case', async () => {
    const w = await f.fresh();
    const p = await w.product('K-2');
    const c = await w.campaign(p, 'paused');
    expect((await w.stage('campaign')).state).toBe('needs_attention');
    await w.setMode('meta_ads', 'live');
    expect((await w.stage('campaign')).state).toBe('in_progress'); // live but only paused
    await t.db.query(`UPDATE campaigns SET status = 'active' WHERE id = $1`, [c]);
    const done = await w.stage('campaign');
    expect(done.state).toBe('completed');
    expect(done.missing).toEqual([]);
    await w.setMode('meta_ads', 'disabled');
    expect((await w.stage('campaign')).state).toBe('needs_attention');
  });

  it('a real approval flow in the demo workspace produces awaiting_approval', async () => {
    const ws = t.seed.workspaces.demo;
    const sup = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 LIMIT 1', [ws])).rows[0].id;
    const p = (await f.call('POST', `/api/w/${ws}/products`, f.owner, { sku: 'FLOW-1', name: 'Flow product', sellingPriceAed: 200 })).json();
    await f.call('POST', `/api/w/${ws}/products/${p.id}/quotes`, f.owner, { supplierId: sup, unitPrice: 5, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4 });
    const created = await f.call('POST', `/api/w/${ws}/campaigns`, f.owner, {
      name: 'Flow', objective: 'sales', productId: p.id, dailyBudgetAed: 100, totalBudgetCapAed: 1400,
      startDate: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10), endDate: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
      audience: { name: 'Flow shoppers', interests: ['Coffee'], locations: ['Dubai'] },
      creatives: [{ name: 'Price', headline: 'Flow', primaryText: 'Flow product for AED 200.00 (VAT included).', callToAction: 'SHOP_NOW' }],
    });
    expect(created.statusCode).toBe(201);
    const cid = created.json().campaign.id;
    expect((await f.call('POST', `/api/w/${ws}/campaigns/${cid}/submit`, f.owner)).statusCode).toBe(200);
    const wf = (await f.call('GET', `/api/w/${ws}/workflow`, f.owner)).json();
    expect(wf.stages.find((s: { key: string }) => s.key === 'campaign').state).toBe('awaiting_approval');
    expect(wf.nextActions.find((a: { id: string }) => a.id === 'campaigns-pending-approval')).toMatchObject({ severity: 'warning', href: '/campaigns?status=pending_approval' });
  });

  it('sales: demo/test orders are excluded and reported; real orders need attention until one is delivered; never completed', async () => {
    const w = await f.fresh();
    const p = await w.product('O-1');
    await w.order(p, { source: 'store_demo', customer: 'Sample Shopper' });
    await w.order(p, { customer: 'Test Buyer (demo)' });
    await w.order(p, { status: 'draft' });
    await w.order(p, { status: 'cancelled' });
    const none = await w.stage('sales');
    expect(none.state).toBe('not_started');
    expect(none.evidence.map((e: { label: string }) => e.label)).toEqual(['2 demo/test orders exist and are excluded']);

    await w.order(p, { status: 'confirmed' });
    const real = await w.stage('sales');
    expect(real.state).toBe('needs_attention');
    expect(real.missing).toEqual(['Sales are recorded, but no store conversion tracking exists, so orders cannot be attributed to a campaign']);
    expect(real.evidence.some((e: { label: string }) => e.label === '1 real order')).toBe(true);
    expect(Date.parse(real.updatedAt)).toBeGreaterThan(Date.now() - 60_000);

    await w.order(p, { status: 'delivered' });
    const delivered = await w.stage('sales');
    expect(delivered.state).toBe('in_progress');
    expect(delivered.missing).toHaveLength(1);
  });

  it('a demo-only delivered order does not move sales', async () => {
    const w = await f.fresh();
    const p = await w.product('O-2');
    await w.order(p, { status: 'delivered', customer: 'Someone (Demo)' });
    expect((await w.stage('sales')).state).toBe('not_started');
  });
});

describe('GET /products/:id/workflow', () => {
  it('is scoped to the product: its own evidence, quotes, scores, campaigns and orders only', async () => {
    const w = await f.fresh();
    const a = await w.product('PA');
    const b = await w.product('PB');
    const sup = await w.supplier();
    await w.evidence(a);
    await w.quote(a, sup, { quality: 'verified', intlShippingPerUnitAed: 3 });
    await w.score(a);
    await w.campaign(a, 'pending_approval', 1);
    await w.order(a, { status: 'delivered' });
    await w.order(b, { status: 'confirmed' });

    const ra = (await f.call('GET', w.api(`/products/${a}/workflow`), f.owner)).json();
    expect(ra.scope).toBe('product');
    const byKey = Object.fromEntries(ra.stages.map((s: { key: string }) => [s.key, s]));
    expect(byKey.discovery.state).toBe('completed');
    expect(byKey.suppliers.state).toBe('completed');
    expect(byKey.economics.state).toBe('completed');
    expect(byKey.economics.href).toBe(`/products/${a}`);
    expect(byKey.content.state).toBe('in_progress');
    expect(byKey.campaign.state).toBe('awaiting_approval');
    expect(byKey.sales.state).toBe('in_progress');

    const rb = (await f.call('GET', w.api(`/products/${b}/workflow`), f.owner)).json();
    const kb = Object.fromEntries(rb.stages.map((s: { key: string }) => [s.key, s]));
    expect(kb.discovery.state).toBe('needs_attention');
    expect(kb.suppliers.state).toBe('not_started');
    expect(kb.economics.state).toBe('blocked');
    expect(kb.content.state).toBe('not_started');
    expect(kb.campaign.state).toBe('not_started');
    expect(kb.sales.state).toBe('needs_attention'); // b's own real, undelivered order only
    expect(rb.notes.some((n: string) => n.includes('only orders containing this product'))).toBe(true);
  });

  it('next actions in product scope link to the product and ignore workspace operations', async () => {
    const w = await f.fresh();
    const p = await w.product('PN');
    const res = (await f.call('GET', w.api(`/products/${p}/workflow`), f.owner)).json();
    const ids = res.nextActions.map((a: { id: string }) => a.id);
    expect(ids).toEqual(['products-without-quote', 'products-without-evidence', 'continue-discovery']);
    expect(res.nextActions[0].href).toBe(`/products/${p}`);
  });

  it('returns 404 for an unknown product, a malformed id, and a product of another workspace', async () => {
    const w = await f.fresh();
    const other = await w.product('MINE');
    expect((await f.call('GET', w.api(`/products/00000000-0000-4000-8000-000000000000/workflow`), f.owner)).statusCode).toBe(404);
    expect((await f.call('GET', w.api(`/products/not-a-uuid/workflow`), f.owner)).statusCode).toBe(400);
    const w2 = await f.fresh();
    expect((await f.call('GET', w2.api(`/products/${other}/workflow`), f.owner)).statusCode).toBe(404);
  });
});

describe('next actions', () => {
  it('prioritises critical, then warning, then info, caps at 8, and uses exact hrefs', async () => {
    const w = await f.fresh();
    const p = await w.product('NA-1');
    // pending campaign (warning), failed run in last 7 days (critical), product without quote/evidence, no stage complete
    await w.campaign(p, 'pending_approval');
    await t.db.query(`INSERT INTO workflow_runs (workspace_id, workflow_key, status, idempotency_key, triggered_by, error, finished_at) VALUES ($1,'product-rescore','failed','na-1','test','boom', now())`, [w.ws]);
    // an old failed run must not count
    await t.db.query(`INSERT INTO workflow_runs (workspace_id, workflow_key, status, idempotency_key, triggered_by, error, started_at, finished_at) VALUES ($1,'product-rescore','failed','na-old','test','old', now() - interval '10 days', now() - interval '10 days')`, [w.ws]);
    // out of stock
    await t.db.query(`INSERT INTO inventory_items (workspace_id, product_id, on_hand, reserved, reorder_level) VALUES ($1,$2,0,0,5)`, [w.ws, p]);
    // order awaiting action, confirmed 3 days ago
    const o = await w.order(p, { status: 'confirmed' });
    await t.db.query(`UPDATE orders SET confirmed_at = now() - interval '3 days' WHERE id = $1`, [o]);
    // conversation needing a human, overdue follow-up
    const lead = (await t.db.query(`INSERT INTO leads (workspace_id, name, phone, phone_norm, source, stage) VALUES ($1,'Lead','050','+971500000001','manual','new') RETURNING id`, [w.ws])).rows[0].id;
    await t.db.query(`INSERT INTO lead_tasks (workspace_id, lead_id, title, due_at, status) VALUES ($1,$2,'Call back', now() - interval '1 day','open')`, [w.ws, lead]);

    const res = await w.workflow();
    const ids = res.nextActions.map((a: { id: string }) => a.id);
    expect(res.nextActions.length).toBeLessThanOrEqual(8);
    expect(res.nextActions[0]).toMatchObject({ id: 'failed-workflow-runs', severity: 'critical', href: '/automation', title: '1 automation run failed in the last 7 days' });
    const rank = { critical: 0, warning: 1, info: 2 } as Record<string, number>;
    const ranks = res.nextActions.map((a: { severity: string }) => rank[a.severity]);
    expect(ranks).toEqual([...ranks].sort());
    const href = (id: string) => res.nextActions.find((a: { id: string }) => a.id === id)?.href;
    expect(href('campaigns-pending-approval')).toBe('/campaigns?status=pending_approval');
    expect(href('out-of-stock')).toBe('/inventory?low=1');
    expect(href('orders-awaiting-action')).toBe('/orders');
    expect(href('overdue-follow-ups')).toBe('/follow-ups');
    expect(href('products-without-quote')).toBe('/products');
    expect(ids).toContain('continue-discovery');
    expect(res.nextActions.filter((a: { id: string }) => a.id === 'failed-workflow-runs')).toHaveLength(1);
  });

  it('a clean workspace only suggests continuing the workflow, at the first incomplete stage', async () => {
    const w = await f.fresh();
    const res = await w.workflow();
    expect(res.nextActions).toEqual([{ id: 'continue-discovery', severity: 'info', kind: 'continue_workflow', title: 'Continue: Product Discovery', detail: 'Add or import your first product', href: '/products' }]);
  });
});

describe('workflow access and isolation', () => {
  it('viewers can read both endpoints', async () => {
    const w = await f.fresh();
    const p = await w.product('V-1');
    expect((await f.call('GET', w.api('/workflow'), f.viewer)).statusCode).toBe(200);
    expect((await f.call('GET', w.api(`/products/${p}/workflow`), f.viewer)).statusCode).toBe(200);
  });

  it('requires authentication', async () => {
    const w = await f.fresh();
    expect((await t.app.inject({ method: 'GET', url: w.api('/workflow') })).statusCode).toBe(401);
  });

  it('another workspace gets 404 for the workflow and for a foreign product', async () => {
    const w = await f.fresh();
    const p = await w.product('ISO-1');
    await w.evidence(p);
    expect((await f.call('GET', w.api('/workflow'), f.other)).statusCode).toBe(404);
    expect((await f.call('GET', w.api(`/products/${p}/workflow`), f.other)).statusCode).toBe(404);
  });

  it('data in one workspace never leaks into another workspace workflow', async () => {
    const a = await f.fresh();
    const b = await f.fresh();
    const p = await a.product('LEAK-1');
    await a.evidence(p);
    await a.quote(p, await a.supplier(), { quality: 'verified', intlShippingPerUnitAed: 5 });
    await a.order(p, { status: 'delivered' });
    await a.campaign(p, 'pending_approval', 2);
    const res = await b.workflow();
    expect(res.stages.map((s: { state: string }) => s.state)).toEqual(['not_started', 'blocked', 'blocked', 'not_started', 'not_started', 'not_started']);
    expect(res.nextActions.map((x: { id: string }) => x.id)).toEqual(['continue-discovery']);
  });
});
