import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, admin: string, operator: string, viewer: string, other: string;
let ws: string, otherWs: string;
let healthy: { id: string; sku: string; name: string; price: number };
let camera: { id: string; price: number };

const api = (path: string) => `/api/w/${ws}${path}`;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown) =>
  t.app.inject({ method, url, headers: t.auth(token), payload: payload as object | undefined });
const plusDays = (n: number) => new Date(Date.now() + 4 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  other = await t.login('owner@other.demo');
  await t.addMember('admin@nexa.demo', 'admin');
  await t.addMember('ops@nexa.demo', 'operator');
  admin = await t.login('admin@nexa.demo');
  operator = await t.login('ops@nexa.demo');
  ws = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;

  // A product with healthy economics, so campaigns on it carry no high-severity risk.
  const p = (await call('POST', api('/products'), owner, { sku: 'HLTH-1', name: 'Healthy Margin Mug', sellingPriceAed: 200 })).json();
  const sup = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 LIMIT 1', [ws])).rows[0].id;
  await call('POST', api(`/products/${p.id}/quotes`), owner, { supplierId: sup, unitPrice: 5, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4, dutyRate: 0.05, clearanceHandlingPerUnitAed: 1 });
  healthy = { id: p.id, sku: 'HLTH-1', name: 'Healthy Margin Mug', price: 200 };
  const c = (await t.db.query("SELECT id, selling_price_aed FROM products WHERE workspace_id = $1 AND sku = 'NX-CAM-005'", [ws])).rows[0];
  camera = { id: c.id, price: c.selling_price_aed };
});
afterAll(() => t.close());

const goodCreative = (name = healthy.name, price = healthy.price) => ({ name: 'Price and product', headline: name.slice(0, 40), primaryText: `${name} for AED ${price.toFixed(2)} (VAT included).`, callToAction: 'SHOP_NOW' });
const baseCampaign = (over: Record<string, unknown> = {}) => ({
  name: 'Mug test', objective: 'sales', productId: healthy.id, dailyBudgetAed: 100, totalBudgetCapAed: 1400, startDate: plusDays(1), endDate: plusDays(14),
  audience: { name: 'Mug shoppers', interests: ['Coffee'], locations: ['Dubai'] }, creatives: [goodCreative()], ...over,
});
async function mk(over: Record<string, unknown> = {}, token = owner) {
  const res = await call('POST', api('/campaigns'), token, baseCampaign(over));
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}
const detail = async (id: string, token = owner) => (await call('GET', api(`/campaigns/${id}`), token)).json();
const submit = (id: string, token = owner) => call('POST', api(`/campaigns/${id}/submit`), token);
const approve = (id: string, token = admin, body: unknown = {}) => call('POST', api(`/campaigns/${id}/approve`), token, body);
const activate = (id: string, token = admin) => call('POST', api(`/campaigns/${id}/activate`), token);
const auditCount = async (action: string, entityId?: string) =>
  (await t.db.query('SELECT count(*)::int n FROM audit_events WHERE action = $1 AND ($2::text IS NULL OR entity_id = $2)', [action, entityId ?? null])).rows[0].n as number;
/** Draft -> pending -> approved. */
async function approved(over: Record<string, unknown> = {}) {
  const c = await mk(over);
  expect((await submit(c.campaign.id)).statusCode).toBe(200);
  expect((await approve(c.campaign.id)).statusCode).toBe(200);
  return c.campaign.id as string;
}
async function active(over: Record<string, unknown> = {}) {
  const id = await approved(over);
  expect((await activate(id)).statusCode).toBe(200);
  return id;
}

describe('creating campaigns', () => {
  it('creates a draft with an ad set, audience and creatives, and records the first status event', async () => {
    const d = await mk();
    expect(d.campaign).toMatchObject({ status: 'draft', version: 1, provider: 'mock', demoMode: true, productName: healthy.name, dailyBudgetAed: 100, totalBudgetCapAed: 1400 });
    expect(d.adSets).toHaveLength(1);
    expect(d.adSets[0]).toMatchObject({ name: 'Main ad set', audienceName: 'Mug shoppers', dailyBudgetAed: 100 });
    expect(d.creatives).toHaveLength(1);
    expect(d.statusHistory[0]).toMatchObject({ from: null, to: 'draft', actor: 'Demo Owner' });
    expect(d.simulated.notice).toContain('not Meta account data');
    expect(await auditCount('campaign.created', d.campaign.id)).toBe(1);
  });

  it('reads the product, price and economics from the catalogue instead of storing copies', async () => {
    const d = await mk();
    expect(d.product).toMatchObject({ sku: 'HLTH-1', priceAed: 200 });
    expect(d.economics.breakEvenCpaAed).toBeGreaterThan(0);
    await call('PATCH', api(`/products/${healthy.id}`), owner, { sellingPriceAed: 210 });
    expect((await detail(d.campaign.id)).product.priceAed).toBe(210);
    await call('PATCH', api(`/products/${healthy.id}`), owner, { sellingPriceAed: 200 });
    const cols = (await t.db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'campaigns'")).rows.map((r) => r.column_name);
    expect(cols).not.toContain('price');
    expect(cols).not.toContain('break_even_cpa');
  });

  it('can reuse an existing audience', async () => {
    const aud = (await call('POST', api('/audiences'), owner, { name: 'Reusable audience', locations: ['Dubai'] })).json();
    const d = await mk({ audience: undefined, audienceId: aud.id });
    expect(d.adSets[0].audienceId).toBe(aud.id);
  });

  it('validates input', async () => {
    const bad: [string, Record<string, unknown>][] = [
      ['daily above cap', { dailyBudgetAed: 2000 }], ['negative budget', { dailyBudgetAed: -5 }], ['end before start', { endDate: plusDays(0) }],
      ['impossible date', { startDate: '2026-02-31' }], ['bad objective', { objective: 'fame' }], ['empty name', { name: '' }], ['headline over 40', { creatives: [{ ...goodCreative(), headline: 'x'.repeat(41) }] }],
      ['bad cta', { creatives: [{ ...goodCreative(), callToAction: 'BUY_BUY_BUY' }] }], ['audience and audienceId', { audienceId: '3f0c9b52-5a52-4a5e-9a53-0a2f5d0a5d11' }],
    ];
    for (const [label, over] of bad) expect((await call('POST', api('/campaigns'), owner, baseCampaign(over))).statusCode, label).toBe(400);
  });

  it('refuses a start date in the past, and archived or rejected products', async () => {
    const past = await call('POST', api('/campaigns'), owner, baseCampaign({ startDate: plusDays(-3), endDate: plusDays(5) }));
    expect(past.statusCode).toBe(422);
    expect(past.json().error).toBe('dates_in_past');
    const a = (await call('POST', api('/products'), owner, { sku: 'ARC-M', name: 'Archived M', sellingPriceAed: 10 })).json();
    await call('POST', api(`/products/${a.id}/archive`), owner);
    expect((await call('POST', api('/campaigns'), owner, baseCampaign({ productId: a.id }))).statusCode).toBe(409);
    const r = (await call('POST', api('/products'), owner, { sku: 'REJ-M', name: 'Rejected M', sellingPriceAed: 10, status: 'rejected' })).json();
    expect((await call('POST', api('/campaigns'), owner, baseCampaign({ productId: r.id }))).statusCode).toBe(409);
  });

  it('lists and filters campaigns', async () => {
    const d = await mk({ name: 'Findable Unique Name', objective: 'traffic' });
    const q = async (qs: string) => (await call('GET', api(`/campaigns?${qs}`), owner)).json().campaigns as { id: string; status: string }[];
    expect((await q('q=Findable')).map((c) => c.id)).toEqual([d.campaign.id]);
    expect((await q('objective=traffic')).some((c) => c.id === d.campaign.id)).toBe(true);
    expect((await q(`productId=${healthy.id}`)).length).toBeGreaterThan(0);
    expect((await q('status=draft')).every((c) => c.status === 'draft')).toBe(true);
    expect((await q('status=completed')).some((c) => c.id === d.campaign.id)).toBe(false);
    expect((await call('GET', api('/campaigns?status=bogus'), owner)).statusCode).toBe(400);
  });
});

describe('budget limits are enforced on the server', () => {
  it('refuses budgets above the workspace limits and writes an audit event', async () => {
    const before = await auditCount('campaign.budget_rejected');
    const res = await call('POST', api('/campaigns'), owner, baseCampaign({ dailyBudgetAed: 501, totalBudgetCapAed: 7000 }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'budget_limit', details: { limits: { maxCampaignDailyAed: 500 }, requested: { dailyBudgetAed: 501 } } });
    const capRes = await call('POST', api('/campaigns'), owner, baseCampaign({ dailyBudgetAed: 100, totalBudgetCapAed: 10001 }));
    expect(capRes.statusCode).toBe(422);
    expect(await auditCount('campaign.budget_rejected')).toBe(before + 2);
  });

  it('refuses an edit that raises the budget above the limit', async () => {
    const d = await mk();
    const res = await call('PATCH', api(`/campaigns/${d.campaign.id}`), owner, { dailyBudgetAed: 900, totalBudgetCapAed: 9000 });
    expect(res.statusCode).toBe(422);
    expect((await detail(d.campaign.id)).campaign.dailyBudgetAed).toBe(100);
  });

  it('only an admin or owner can change the limits; changed limits apply immediately', async () => {
    expect((await call('PATCH', api('/marketing/settings'), operator, { maxCampaignDailyAed: 50 })).statusCode).toBe(403);
    expect((await call('PATCH', api('/marketing/settings'), viewer, { maxCampaignDailyAed: 50 })).statusCode).toBe(403);
    expect(await auditCount('campaign.unauthorized_attempt')).toBeGreaterThan(0);
    expect((await call('PATCH', api('/marketing/settings'), admin, { maxCampaignDailyAed: 80, maxCampaignTotalAed: 5000 })).json()).toMatchObject({ maxCampaignDailyAed: 80 });
    expect((await call('POST', api('/campaigns'), owner, baseCampaign())).statusCode).toBe(422); // 100 > 80
    expect((await call('PATCH', api('/marketing/settings'), admin, { maxCampaignDailyAed: 500, maxCampaignTotalAed: 10000 })).statusCode).toBe(200);
    expect((await call('PATCH', api('/marketing/settings'), admin, { alertThresholdPct: 5 })).statusCode).toBe(400);
    expect((await call('PATCH', api('/marketing/settings'), admin, {})).statusCode).toBe(400);
  });

  it('limits the total daily budget of ACTIVE campaigns and refuses the activation that would exceed it', async () => {
    await call('PATCH', api('/marketing/settings'), admin, { maxActiveDailyAed: 250 });
    try {
      const first = await active({ dailyBudgetAed: 150, totalBudgetCapAed: 2100 });
      const second = await approved({ dailyBudgetAed: 150, totalBudgetCapAed: 2100 });
      const refused = await activate(second);
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error).toBe('budget_limit');
      expect((await detail(second)).campaign.status).toBe('approved');
      expect((await detail(first)).campaign.status).toBe('active');
      expect(await auditCount('campaign.budget_rejected', second)).toBe(1);
    } finally {
      await call('PATCH', api('/marketing/settings'), admin, { maxActiveDailyAed: 1500 });
    }
  });
});

describe('editing and change control', () => {
  it('non-material edits (name, description) keep the version and the approval', async () => {
    const id = await approved();
    const before = (await detail(id)).campaign.version;
    const res = await call('PATCH', api(`/campaigns/${id}`), owner, { name: 'Renamed only', description: 'Notes' });
    expect(res.json().campaign).toMatchObject({ name: 'Renamed only', version: before, status: 'approved' });
    expect((await detail(id)).approvals[0].decision).toBe('approved');
  });

  it('a material edit bumps the version, withdraws the approval and returns the campaign to draft', async () => {
    for (const [label, patch] of [['budget', { dailyBudgetAed: 120 }], ['dates', { endDate: plusDays(20) }], ['objective', { objective: 'traffic' }], ['cap', { totalBudgetCapAed: 1600 }]] as const) {
      const id = await approved();
      const v = (await detail(id)).campaign.version;
      const res = await call('PATCH', api(`/campaigns/${id}`), owner, patch);
      expect(res.statusCode, label).toBe(200);
      const d = res.json();
      expect(d.campaign.status, label).toBe('draft');
      expect(d.campaign.version, label).toBe(v + 1);
      expect(d.approvals[0], label).toMatchObject({ decision: 'invalidated' });
      expect(d.approvals[0].invalidatedReason).toContain(Object.keys(patch)[0]);
      expect(d.statusHistory[0].reason, label).toContain('Approval withdrawn');
      expect((await activate(id)).statusCode, label).toBe(409);
      expect(await auditCount('campaign.approval_invalidated', id), label).toBe(1);
    }
  });

  it('changing the product, an ad set, an audience or any creative text is material too', async () => {
    const other2 = (await call('POST', api('/products'), owner, { sku: 'HLTH-2', name: 'Second Mug', sellingPriceAed: 150 })).json();

    let id = await approved();
    expect((await call('PATCH', api(`/campaigns/${id}`), owner, { productId: other2.id })).json().campaign.status).toBe('draft');

    id = await approved();
    const adSetId = (await detail(id)).adSets[0].id;
    expect((await call('PATCH', api(`/ad-sets/${adSetId}`), owner, { dailyBudgetAed: 90 })).json().campaign.status).toBe('draft');

    id = await approved();
    const creativeId = (await detail(id)).creatives[0].id;
    const edited = await call('PATCH', api(`/creatives/${creativeId}`), owner, { primaryText: `${healthy.name} for AED 200.00 incl. VAT.` });
    expect(edited.json().campaign.status).toBe('draft');
    expect(edited.json().approvals[0].decision).toBe('invalidated');

    id = await approved();
    expect((await call('POST', api(`/campaigns/${id}/creatives`), owner, goodCreative())).json().campaign.status).toBe('draft');

    id = await approved();
    const cid = (await detail(id)).creatives[0].id;
    expect((await call('POST', api(`/creatives/${cid}/archive`), owner)).json().campaign.status).toBe('draft');

    id = await approved();
    const audId = (await detail(id)).adSets[0].audienceId;
    expect((await call('PATCH', api(`/audiences/${audId}`), owner, { ageMax: 40 })).statusCode).toBe(200);
    expect((await detail(id)).campaign.status).toBe('draft');
    expect((await detail(id)).approvals[0].decision).toBe('invalidated');
  });

  it('renaming a creative or editing its internal brief does not withdraw approval', async () => {
    const id = await approved();
    const cid = (await detail(id)).creatives[0].id;
    const res = await call('PATCH', api(`/creatives/${cid}`), owner, { name: 'Renamed creative', brief: 'Shoot on white background' });
    expect(res.json().campaign.status).toBe('approved');
  });

  it('a pending request is withdrawn by an edit, so an old request can never be approved', async () => {
    const c = await mk();
    await submit(c.campaign.id);
    await call('PATCH', api(`/campaigns/${c.campaign.id}`), owner, { dailyBudgetAed: 110 });
    const res = await approve(c.campaign.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('invalid_state');
  });

  it('an ACTIVE campaign cannot be changed: pause first. After pausing, a change needs fresh approval', async () => {
    const id = await active();
    for (const res of [
      await call('PATCH', api(`/campaigns/${id}`), owner, { dailyBudgetAed: 120 }),
      await call('PATCH', api(`/creatives/${(await detail(id)).creatives[0].id}`), owner, { headline: 'New headline' }),
      await call('PATCH', api(`/ad-sets/${(await detail(id)).adSets[0].id}`), owner, { dailyBudgetAed: 50 }),
    ]) { expect(res.statusCode).toBe(409); expect(res.json().error).toBe('campaign_active'); }
    expect((await call('PATCH', api(`/campaigns/${id}`), owner, { name: 'Allowed while active' })).statusCode).toBe(200);

    expect((await call('POST', api(`/campaigns/${id}/pause`), operator)).statusCode).toBe(200);
    const after = await call('PATCH', api(`/campaigns/${id}`), owner, { dailyBudgetAed: 120 });
    expect(after.json().campaign).toMatchObject({ status: 'draft', version: 2 });
    expect((await call('POST', api(`/campaigns/${id}/resume`), admin)).statusCode).toBe(409);
  });

  it('a completed campaign is final', async () => {
    const id = await active();
    expect((await call('POST', api(`/campaigns/${id}/complete`), admin)).json().campaign.status).toBe('completed');
    expect((await call('PATCH', api(`/campaigns/${id}`), owner, { name: 'x' })).statusCode).toBe(409);
    expect((await activate(id)).statusCode).toBe(409);
    expect((await call('POST', api(`/campaigns/${id}/pause`), admin)).statusCode).toBe(409);
    expect((await call('POST', api(`/campaigns/${id}/resume`), admin)).statusCode).toBe(409);
  });
});

describe('claims: unsupported ad copy cannot be submitted', () => {
  const submitWith = async (primaryText: string, headline = healthy.name) => {
    const c = await mk({ creatives: [{ ...goodCreative(), headline, primaryText }] });
    return { id: c.campaign.id as string, res: await submit(c.campaign.id) };
  };

  it('blocks a wrong AED price, foreign currency, discounts, delivery, guarantees, superlatives, scarcity and health claims', async () => {
    const cases: [string, string][] = [
      [`${healthy.name} now AED 150.00`, 'ungrounded_price'], [`${healthy.name} for $55`, 'foreign_currency'], [`${healthy.name}: 20% off today`, 'discount_claim'],
      [`${healthy.name} with free delivery`, 'free_delivery'], [`${healthy.name}, 2 year warranty`, 'guarantee'], [`The best mug in Dubai`, 'superlative'],
      [`${healthy.name}. Limited stock!`, 'scarcity'], [`${healthy.name} relieves pain`, 'health_claim'],
    ];
    for (const [text, code] of cases) {
      const { res } = await submitWith(text);
      expect(res.statusCode, text).toBe(422);
      expect(res.json().error, text).toBe('unsupported_claims');
      expect(res.json().details.creatives[0].issues.map((i: { code: string }) => i.code), text).toContain(code);
    }
  });

  it('shows claim issues on the creative before submitting, and allows submission once fixed', async () => {
    const c = await mk({ creatives: [{ ...goodCreative(), primaryText: `${healthy.name} for AED 99.00 only` }] });
    const d = await detail(c.campaign.id);
    expect(d.creatives[0].claimsOk).toBe(false);
    expect(d.creatives[0].claimIssues[0]).toMatchObject({ code: 'ungrounded_price', severity: 'block' });
    await call('PATCH', api(`/creatives/${d.creatives[0].id}`), owner, { primaryText: `${healthy.name} for AED 200.00 (VAT included).` });
    expect((await submit(c.campaign.id)).statusCode).toBe(200);
  });

  it('warnings about unverified feature words do not block, but are shown', async () => {
    const { id, res } = await submitWith(`A durable ${healthy.name} for AED 200.00`);
    expect(res.statusCode).toBe(200);
    expect((await detail(id)).creatives[0].claimIssues.map((i: { code: string }) => i.code)).toContain('unverified_feature');
  });

  it('is checked against TODAY\'s price: a price change after submission stops the approval', async () => {
    const c = await mk();
    await submit(c.campaign.id);
    await call('PATCH', api(`/products/${healthy.id}`), owner, { sellingPriceAed: 220 });
    try {
      const res = await approve(c.campaign.id);
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('not_ready');
      expect(JSON.stringify(res.json().details)).toContain('ungrounded_price');
    } finally {
      await call('PATCH', api(`/products/${healthy.id}`), owner, { sellingPriceAed: 200 });
    }
  });
});

describe('submitting for approval', () => {
  it('moves a draft to pending approval with a request bound to the version and budgets', async () => {
    const c = await mk();
    const res = await submit(c.campaign.id);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.campaign.status).toBe('pending_approval');
    expect(d.approvals[0]).toMatchObject({ decision: 'pending', campaignVersion: 1, requestedBy: 'Demo Owner', requestedDailyAed: 100, requestedCapAed: 1400 });
    expect(d.statusHistory[0]).toMatchObject({ from: 'draft', to: 'pending_approval' });
    expect(await auditCount('campaign.submitted', c.campaign.id)).toBe(1);
  });

  it('refuses an incomplete campaign and a second submission', async () => {
    const noCreative = await mk({ creatives: [] });
    const res = await submit(noCreative.campaign.id);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'not_ready' });
    expect(res.json().details.problems.join(' ')).toContain('creative');

    const noAudience = await mk({ audience: undefined });
    expect((await submit(noAudience.campaign.id)).json().details.problems.join(' ')).toContain('audience');

    const c = await mk();
    await submit(c.campaign.id);
    expect((await submit(c.campaign.id)).statusCode).toBe(409);
  });

  it('refuses ad sets whose budgets add up to more than the campaign budget', async () => {
    const c = await mk();
    const aud = (await detail(c.campaign.id)).adSets[0].audienceId;
    await call('POST', api(`/campaigns/${c.campaign.id}/ad-sets`), owner, { name: 'Second', audienceId: aud, dailyBudgetAed: 60 });
    const res = await submit(c.campaign.id);
    expect(res.statusCode).toBe(422);
    expect(res.json().details.problems.join(' ')).toContain('add up to');
  });

  it('records the risks that existed when the request was made', async () => {
    const c = await mk({ productId: camera.id, creatives: [goodCreative('Mini Dash Camera', camera.price)] });
    await submit(c.campaign.id);
    const snapshot = (await t.db.query('SELECT risk_snapshot FROM campaign_approvals WHERE campaign_id = $1', [c.campaign.id])).rows[0].risk_snapshot as { code: string }[];
    expect(snapshot.map((r) => r.code)).toContain('unknown_profitability');
  });
});

describe('approval: an authorised human, recorded and bound to a version', () => {
  it('only an admin or owner can approve or reject; refusals are audited and change nothing', async () => {
    const c = await mk();
    await submit(c.campaign.id);
    const before = await auditCount('campaign.unauthorized_attempt', c.campaign.id);
    for (const [token, who] of [[operator, 'operator'], [viewer, 'viewer']] as const) {
      expect((await approve(c.campaign.id, token)).statusCode, who).toBe(403);
      expect((await call('POST', api(`/campaigns/${c.campaign.id}/reject`), token, { reason: 'nope nope' })).statusCode, who).toBe(403);
    }
    expect(await auditCount('campaign.unauthorized_attempt', c.campaign.id)).toBe(before + 2); // the operator's approve and reject; the viewer is stopped earlier by the write gate
    expect((await detail(c.campaign.id)).campaign.status).toBe('pending_approval');
  });

  it('records approver, time, approved budgets and the campaign version', async () => {
    const c = await mk();
    await submit(c.campaign.id);
    const res = await approve(c.campaign.id, admin, { note: 'Looks good' });
    expect(res.statusCode).toBe(200);
    const a = res.json().approvals[0];
    expect(res.json().campaign.status).toBe('approved');
    expect(a).toMatchObject({ decision: 'approved', decidedBy: 'admin', campaignVersion: 1, approvedDailyAed: 100, approvedCapAed: 1400, note: 'Looks good' });
    expect(a.decidedAt).toBeTruthy();
    const ev = (await t.db.query("SELECT metadata, actor_user_id FROM audit_events WHERE action = 'campaign.approved' AND entity_id = $1", [c.campaign.id])).rows[0];
    expect(ev.metadata).toMatchObject({ version: 1, approvedDaily: 100, approvedCap: 1400 });
  });

  it('requires the approver to acknowledge high-severity risks', async () => {
    const c = await mk({ productId: camera.id, creatives: [goodCreative('Mini Dash Camera', camera.price)] });
    await submit(c.campaign.id);
    const refused = await approve(c.campaign.id);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ error: 'risks_not_acknowledged', details: { risks: [{ code: 'unknown_profitability' }] } });
    expect((await detail(c.campaign.id)).campaign.status).toBe('pending_approval');
    const ok = await approve(c.campaign.id, admin, { acknowledgeRisks: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().approvals[0].acknowledgedRisks).toBe(true);
  });

  it('can be rejected with a reason, which returns the campaign to draft', async () => {
    const c = await mk();
    await submit(c.campaign.id);
    expect((await call('POST', api(`/campaigns/${c.campaign.id}/reject`), admin, { reason: 'x' })).statusCode).toBe(400);
    const res = await call('POST', api(`/campaigns/${c.campaign.id}/reject`), admin, { reason: 'Budget too high for the test' });
    expect(res.json().campaign.status).toBe('draft');
    expect(res.json().approvals[0]).toMatchObject({ decision: 'rejected', note: 'Budget too high for the test', decidedBy: 'admin' });
    expect((await activate(c.campaign.id)).statusCode).toBe(409);
    expect((await submit(c.campaign.id)).statusCode).toBe(200); // can be revised and submitted again
  });

  it('cannot approve a draft, an approved or a completed campaign', async () => {
    const draft = await mk();
    expect((await approve(draft.campaign.id)).statusCode).toBe(409);
    const id = await approved();
    expect((await approve(id)).statusCode).toBe(409);
  });
});

describe('activation: explicit, once, and simulated', () => {
  it('needs an admin or owner; others are refused and audited', async () => {
    const id = await approved();
    const before = await auditCount('campaign.unauthorized_attempt', id);
    expect((await activate(id, operator)).statusCode).toBe(403);
    expect((await activate(id, viewer)).statusCode).toBe(403);
    expect(await auditCount('campaign.unauthorized_attempt', id)).toBe(before + 1);
    expect((await detail(id)).campaign.status).toBe('approved');
    expect(t.ads.calls.filter((c) => c.campaignId === id)).toEqual([]);
  });

  it('cannot activate a draft or a pending campaign', async () => {
    const draft = await mk();
    expect((await activate(draft.campaign.id)).json().error).toBe('not_approved');
    const pending = await mk();
    await submit(pending.campaign.id);
    expect((await activate(pending.campaign.id)).json().error).toBe('not_approved');
    expect(await auditCount('campaign.activation_refused', draft.campaign.id)).toBe(1);
  });

  it('activates through the MOCK provider only: simulated, no real campaign id, approval consumed', async () => {
    const id = await approved();
    const res = await activate(id);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.campaign).toMatchObject({ status: 'active', provider: 'mock', demoMode: true });
    expect(d.campaign.externalId).toMatch(/^mock-campaign-/);
    expect(d.campaign.activatedAt).toBeTruthy();
    expect(d.statusHistory[0].reason).toContain('simulated');
    expect(d.approvals[0].decision).toBe('consumed');
    expect(d.approvals[0].consumedAt).toBeTruthy();
    const calls = t.ads.calls.filter((c) => c.campaignId === id);
    expect(calls).toEqual([expect.objectContaining({ action: 'activate', key: `activate-${id}-v1` })]);
    const ev = (await t.db.query("SELECT metadata FROM audit_events WHERE action = 'campaign.activated' AND entity_id = $1", [id])).rows[0].metadata;
    expect(ev).toMatchObject({ provider: 'mock', delivery: 'simulated', version: 1, approvedDaily: 100, approvedCap: 1400 });
  });

  it('refuses to activate twice and never repeats the spend authorisation', async () => {
    const id = await active();
    const again = await activate(id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('already_active');
    expect(t.ads.calls.filter((c) => c.campaignId === id && c.action === 'activate')).toHaveLength(1);
    expect(await auditCount('campaign.activation_refused', id)).toBe(1);
    expect((await t.db.query("SELECT count(*)::int n FROM campaign_approvals WHERE campaign_id = $1 AND decision = 'consumed'", [id])).rows[0].n).toBe(1);
  });

  it('simultaneous activation requests produce exactly one activation', async () => {
    const id = await approved();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => activate(id)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(t.ads.calls.filter((c) => c.campaignId === id && c.action === 'activate')).toHaveLength(1);
    expect((await t.db.query("SELECT count(*)::int n FROM campaign_status_events WHERE campaign_id = $1 AND to_status = 'active'", [id])).rows[0].n).toBe(1);
  });

  it('a price change after approval withdraws the approval instead of running stale copy', async () => {
    const id = await approved();
    await call('PATCH', api(`/products/${healthy.id}`), owner, { sellingPriceAed: 230 });
    try {
      const res = await activate(id);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('stale_creative');
      const d = await detail(id);
      expect(d.campaign.status).toBe('draft');
      expect(d.approvals[0].decision).toBe('invalidated');
      expect(t.ads.calls.filter((c) => c.campaignId === id)).toEqual([]);
    } finally {
      await call('PATCH', api(`/products/${healthy.id}`), owner, { sellingPriceAed: 200 });
    }
  });

  it('an archived product blocks activation', async () => {
    const p = (await call('POST', api('/products'), owner, { sku: 'ARC-A', name: 'Archived Later', sellingPriceAed: 90 })).json();
    // No supplier quote, so the approver must acknowledge the high-severity "unknown profitability" risk.
    const c = await mk({ productId: p.id, creatives: [goodCreative('Archived Later', 90)] });
    await submit(c.campaign.id);
    expect((await approve(c.campaign.id, admin, { acknowledgeRisks: true })).statusCode).toBe(200);
    const id = c.campaign.id as string;
    await call('POST', api(`/products/${p.id}/archive`), owner);
    const res = await activate(id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('product_unavailable');
  });

  it('a failing provider leaves the campaign approved and the approval unused, and a retry works', async () => {
    const id = await approved();
    t.ads.failNext = true;
    const res = await activate(id);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: 'provider_error', message: expect.stringContaining('Nothing was changed') });
    const d = await detail(id);
    expect(d.campaign.status).toBe('approved');
    expect(d.approvals[0].decision).toBe('approved');
    expect(await auditCount('campaign.activation_failed', id)).toBe(1);
    expect((await activate(id)).statusCode).toBe(200);
  });

  it('a live provider that is not configured refuses, names the missing settings (not values), and changes nothing', async () => {
    const id = await approved();
    await t.db.query("UPDATE integration_status SET mode = 'live' WHERE workspace_id = $1 AND provider = 'meta_ads'", [ws]);
    try {
      const res = await activate(id);
      expect(res.statusCode).toBe(502);
      expect(res.json().message).toContain('not configured');
      expect(res.json().message).toContain('META_ACCESS_TOKEN');
      expect((await detail(id)).campaign).toMatchObject({ status: 'approved', provider: 'mock', externalId: null });
      expect(t.ads.calls.filter((c) => c.campaignId === id)).toEqual([]);
    } finally {
      await t.db.query("UPDATE integration_status SET mode = 'mock' WHERE workspace_id = $1 AND provider = 'meta_ads'", [ws]);
    }
  });
});

describe('pause, resume and complete', () => {
  it('any operator can pause (it reduces spend); resuming and completing need an admin or owner', async () => {
    const id = await active();
    expect((await call('POST', api(`/campaigns/${id}/pause`), viewer)).statusCode).toBe(403);
    const paused = await call('POST', api(`/campaigns/${id}/pause`), operator, { reason: 'Checking results' });
    expect(paused.json().campaign.status).toBe('paused');
    expect(paused.json().statusHistory[0]).toMatchObject({ to: 'paused', reason: 'Checking results', actor: 'ops' });
    expect((await call('POST', api(`/campaigns/${id}/resume`), operator)).statusCode).toBe(403);
    expect((await call('POST', api(`/campaigns/${id}/pause`), operator)).statusCode).toBe(409); // already paused
    expect((await call('POST', api(`/campaigns/${id}/resume`), admin)).json().campaign.status).toBe('active');
    expect((await call('POST', api(`/campaigns/${id}/complete`), operator)).statusCode).toBe(403);
    expect((await call('POST', api(`/campaigns/${id}/complete`), admin)).json().campaign.status).toBe('completed');
    const actions = t.ads.calls.filter((c) => c.externalId && c.key.includes(id)).map((c) => c.action);
    expect(actions).toEqual(['activate', 'pause', 'resume', 'complete']);
  });

  it('resuming does not create a second approval or a second activation', async () => {
    const id = await active();
    await call('POST', api(`/campaigns/${id}/pause`), operator);
    await call('POST', api(`/campaigns/${id}/resume`), admin);
    expect(t.ads.calls.filter((c) => c.campaignId === id && c.action === 'activate')).toHaveLength(1);
    expect((await t.db.query('SELECT count(*)::int n FROM campaign_approvals WHERE campaign_id = $1', [id])).rows[0].n).toBe(1);
  });

  it('cannot resume once the spend cap has been reached', async () => {
    const id = await active({ dailyBudgetAed: 50, totalBudgetCapAed: 100 });
    await call('POST', api(`/campaigns/${id}/pause`), operator);
    await t.db.query("INSERT INTO campaign_daily_metrics (workspace_id, campaign_id, metric_date, spend_aed, source) VALUES ($1,$2,current_date,100,'simulated')", [ws, id]);
    const res = await call('POST', api(`/campaigns/${id}/resume`), admin);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('cap_reached');
  });

  it('a provider failure while pausing changes nothing', async () => {
    const id = await active();
    t.ads.failNext = true;
    expect((await call('POST', api(`/campaigns/${id}/pause`), operator)).statusCode).toBe(502);
    expect((await detail(id)).campaign.status).toBe('active');
  });
});

describe('history and audit', () => {
  it('keeps a full status history and an audit trail naming who did what', async () => {
    const id = await active();
    await call('POST', api(`/campaigns/${id}/pause`), operator);
    const d = await detail(id);
    expect(d.statusHistory.map((e: { to: string }) => e.to)).toEqual(['paused', 'active', 'approved', 'pending_approval', 'draft']);
    const hist = (await call('GET', api(`/campaigns/${id}/history`), viewer)).json().events as { action: string; actor: string }[];
    const byAction = Object.fromEntries(hist.map((e) => [e.action, e.actor]));
    expect(byAction).toMatchObject({ 'campaign.created': 'Demo Owner', 'campaign.submitted': 'Demo Owner', 'campaign.approved': 'admin', 'campaign.activated': 'admin', 'campaign.paused': 'ops' });
  });
});

describe('workspace isolation', () => {
  let id: string, creativeId: string, adSetId: string, audienceId: string;
  beforeAll(async () => {
    id = await approved();
    const d = await detail(id);
    creativeId = d.creatives[0].id; adSetId = d.adSets[0].id; audienceId = d.adSets[0].audienceId;
  });

  it('another client cannot see or act on the campaign through any route', async () => {
    const o = `/api/w/${otherWs}`;
    const attempts: [string, 'GET' | 'POST' | 'PATCH', string, unknown?][] = [
      ['detail', 'GET', `${o}/campaigns/${id}`], ['history', 'GET', `${o}/campaigns/${id}/history`], ['metrics', 'GET', `${o}/campaigns/${id}/metrics`],
      ['patch', 'PATCH', `${o}/campaigns/${id}`, { name: 'x' }], ['ad set', 'POST', `${o}/campaigns/${id}/ad-sets`, { name: 'x', dailyBudgetAed: 10 }],
      ['ad set patch', 'PATCH', `${o}/ad-sets/${adSetId}`, { name: 'x' }], ['creative', 'POST', `${o}/campaigns/${id}/creatives`, goodCreative()],
      ['creative patch', 'PATCH', `${o}/creatives/${creativeId}`, { name: 'x' }], ['creative archive', 'POST', `${o}/creatives/${creativeId}/archive`],
      ['audience patch', 'PATCH', `${o}/audiences/${audienceId}`, { name: 'x' }], ['audience archive', 'POST', `${o}/audiences/${audienceId}/archive`],
      ['submit', 'POST', `${o}/campaigns/${id}/submit`], ['approve', 'POST', `${o}/campaigns/${id}/approve`, {}], ['reject', 'POST', `${o}/campaigns/${id}/reject`, { reason: 'abcd' }],
      ['activate', 'POST', `${o}/campaigns/${id}/activate`], ['pause', 'POST', `${o}/campaigns/${id}/pause`, {}], ['resume', 'POST', `${o}/campaigns/${id}/resume`], ['complete', 'POST', `${o}/campaigns/${id}/complete`],
      ['demo path', 'GET', `/api/w/${ws}/campaigns/${id}`], ['demo path activate', 'POST', `/api/w/${ws}/campaigns/${id}/activate`],
      ['demo list', 'GET', `/api/w/${ws}/campaigns`], ['demo report', 'GET', `/api/w/${ws}/marketing/report`], ['demo settings', 'GET', `/api/w/${ws}/marketing/settings`],
    ];
    const before = t.ads.calls.length;
    for (const [name, method, url, body] of attempts) expect((await call(method, url, other, body)).statusCode, name).toBe(404);
    expect(t.ads.calls.length).toBe(before);
    expect((await detail(id)).campaign.status).toBe('approved');
  });

  it('cannot create a campaign for another workspace\'s product, or use its audience', async () => {
    const otherProduct = (await t.db.query('SELECT id FROM products WHERE workspace_id = $1', [otherWs])).rows[0].id;
    expect((await call('POST', api('/campaigns'), owner, baseCampaign({ productId: otherProduct }))).statusCode).toBe(404);
    const otherAud = (await call('POST', `/api/w/${otherWs}/audiences`, other, { name: 'Theirs' })).json().id;
    expect((await call('POST', api('/campaigns'), owner, baseCampaign({ audience: undefined, audienceId: otherAud }))).statusCode).toBe(404);
    expect((await call('PATCH', api(`/ad-sets/${adSetId}`), owner, { audienceId: otherAud })).statusCode).toBe(404);
    expect((await call('GET', `/api/w/${otherWs}/campaigns`, other)).json().campaigns).toEqual([]);
  });

  it('the database blocks cross-workspace campaigns, ad sets, creatives and metrics', async () => {
    const otherProduct = (await t.db.query('SELECT id FROM products WHERE workspace_id = $1', [otherWs])).rows[0].id;
    await expect(t.db.query("INSERT INTO campaigns (workspace_id, name, objective, product_id, daily_budget_aed, total_budget_cap_aed, start_date, end_date) VALUES ($1,'x','sales',$2,1,2,current_date,current_date)", [ws, otherProduct])).rejects.toThrow(/foreign key/i);
    await expect(t.db.query("INSERT INTO ad_sets (workspace_id, campaign_id, name, daily_budget_aed) VALUES ($1,$2,'x',1)", [otherWs, id])).rejects.toThrow(/foreign key/i);
    await expect(t.db.query("INSERT INTO creatives (workspace_id, campaign_id, name, headline, primary_text) VALUES ($1,$2,'x','x','x')", [otherWs, id])).rejects.toThrow(/foreign key/i);
    await expect(t.db.query("INSERT INTO campaign_daily_metrics (workspace_id, campaign_id, metric_date) VALUES ($1,$2,current_date)", [otherWs, id])).rejects.toThrow(/foreign key/i);
    await expect(t.db.query("INSERT INTO campaign_approvals (workspace_id, campaign_id, campaign_version, requested_daily_aed, requested_cap_aed) VALUES ($1,$2,1,1,1)", [otherWs, id])).rejects.toThrow(/foreign key/i);
  });

  it('allows only one open approval per campaign at the database level', async () => {
    const c = await mk();
    await submit(c.campaign.id);
    await expect(t.db.query("INSERT INTO campaign_approvals (workspace_id, campaign_id, campaign_version, requested_daily_aed, requested_cap_aed) VALUES ($1,$2,1,1,1)", [ws, c.campaign.id])).rejects.toThrow(/duplicate key/i);
  });
});

describe('permissions', () => {
  it('a viewer can read everything but cannot create, edit or act', async () => {
    const id = await approved();
    for (const url of ['/campaigns', `/campaigns/${id}`, `/campaigns/${id}/history`, `/campaigns/${id}/metrics`, '/audiences', '/marketing/summary', '/marketing/report', '/marketing/settings', '/marketing/provider']) {
      expect((await call('GET', api(url), viewer)).statusCode, url).toBe(200);
    }
    const d = await detail(id);
    const writes: [string, 'POST' | 'PATCH', unknown][] = [
      ['/campaigns', 'POST', baseCampaign()], [`/campaigns/${id}`, 'PATCH', { name: 'x' }], [`/campaigns/${id}/submit`, 'POST', undefined], [`/campaigns/${id}/approve`, 'POST', {}],
      [`/campaigns/${id}/activate`, 'POST', undefined], [`/campaigns/${id}/pause`, 'POST', {}], [`/campaigns/${id}/creatives`, 'POST', goodCreative()],
      [`/creatives/${d.creatives[0].id}`, 'PATCH', { name: 'x' }], [`/ad-sets/${d.adSets[0].id}`, 'PATCH', { name: 'x' }], ['/audiences', 'POST', { name: 'x' }], ['/marketing/plan', 'POST', { productId: healthy.id }],
    ];
    for (const [url, method, body] of writes) expect((await call(method, api(url), viewer, body)).statusCode, url).toBe(403);
    expect((await detail(id)).campaign.status).toBe('approved');
  });

  it('requires authentication', async () => {
    expect((await t.app.inject({ method: 'GET', url: api('/campaigns') })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: api('/campaigns/00000000-0000-4000-8000-000000000000/activate') })).statusCode).toBe(401);
  });
});

describe('audiences', () => {
  it('creates, edits, archives and restores audiences, with validation', async () => {
    const a = (await call('POST', api('/audiences'), owner, { name: 'Gym goers', ageMin: 20, ageMax: 40, interests: ['Fitness'], locations: ['Dubai', 'Sharjah'] })).json();
    expect(a).toMatchObject({ name: 'Gym goers', ageMin: 20, ageMax: 40, source: 'manual' });
    expect((await call('PATCH', api(`/audiences/${a.id}`), owner, { ageMin: 50 })).statusCode).toBe(400);
    expect((await call('POST', api('/audiences'), owner, { name: 'Bad', ageMin: 10 })).statusCode).toBe(400);
    expect((await call('POST', api('/audiences'), owner, { name: 'Bad', locations: ['Mars'] })).statusCode).toBe(400);
    expect((await call('PATCH', api(`/audiences/${a.id}`), owner, { interests: ['Fitness', 'Running'] })).json().interests).toEqual(['Fitness', 'Running']);
    expect((await call('POST', api(`/audiences/${a.id}/archive`), owner)).json().archivedAt).toBeTruthy();
    expect((await call('GET', api('/audiences'), owner)).json().audiences.some((x: { id: string }) => x.id === a.id)).toBe(false);
    expect((await call('GET', api('/audiences?archived=true'), owner)).json().audiences.some((x: { id: string }) => x.id === a.id)).toBe(true);
    expect((await call('PATCH', api(`/audiences/${a.id}`), owner, { name: 'x' })).statusCode).toBe(409);
    expect((await call('POST', api(`/audiences/${a.id}/restore`), owner)).json().archivedAt).toBeNull();
  });

  it('an audience used by a live or pending campaign cannot be archived or changed while the campaign is active', async () => {
    const id = await active();
    const audId = (await detail(id)).adSets[0].audienceId;
    expect((await call('POST', api(`/audiences/${audId}/archive`), owner)).json().error).toBe('audience_in_use');
    const res = await call('PATCH', api(`/audiences/${audId}`), owner, { ageMax: 30 });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('campaign_active');
    expect((await call('PATCH', api(`/audiences/${audId}`), owner, { rationale: 'Just a note' })).statusCode).toBe(200); // not targeting
  });
});
