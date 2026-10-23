import { analyzeClaims } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockCampaignPlanner, type PlannerInput } from '../src/adapters/campaignPlanner.js';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string, other: string, operator: string;
let ws: string, otherWs: string;
const api = (path: string) => `/api/w/${ws}${path}`;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown) =>
  t.app.inject({ method, url, headers: t.auth(token), payload: payload as object | undefined });

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  other = await t.login('owner@other.demo');
  await t.addMember('ops@nexa.demo', 'operator');
  operator = await t.login('ops@nexa.demo');
  ws = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;
});
afterAll(() => t.close());

const productId = async (sku: string) => (await t.db.query('SELECT id FROM products WHERE workspace_id = $1 AND sku = $2', [ws, sku])).rows[0].id as string;
const plan = async (sku: string, extra: Record<string, unknown> = {}, token = owner) => call('POST', api('/marketing/plan'), token, { productId: await productId(sku), ...extra });

describe('the planner is honest about what it is', () => {
  it('says it is rule-based and not a language model', async () => {
    const res = await plan('NX-LED-001');
    expect(res.statusCode).toBe(200);
    expect(res.json().plan).toMatchObject({ provider: 'mock-planner-v1', isLanguageModel: false, label: 'Rule-based planner (not an AI language model)' });
    const info = (await call('GET', api('/marketing/provider'), owner)).json();
    expect(info.planner).toMatchObject({ isLanguageModel: false });
    expect(info).toMatchObject({ mode: 'mock', provider: 'mock', demoMode: true });
  });

  it('is deterministic', async () => {
    const a = (await plan('NX-LED-001')).json();
    const b = (await plan('NX-LED-001')).json();
    expect(a).toEqual(b);
  });
});

describe('grounding: copy, prices and economics come from the database', () => {
  it('quotes the current catalogue price and name in every variant', async () => {
    const price = (await t.db.query("SELECT selling_price_aed FROM products WHERE workspace_id = $1 AND sku = 'NX-LED-001'", [ws])).rows[0].selling_price_aed as number;
    const res = (await plan('NX-LED-001')).json();
    expect(res.plan.copyVariants.length).toBeGreaterThanOrEqual(3);
    for (const v of res.plan.copyVariants) {
      expect(v.primaryText, v.name).toContain(`AED ${price.toFixed(2)}`);
      expect(v.headline.length).toBeLessThanOrEqual(40);
      expect(v.claims.some((c: { kind: string; source: string }) => c.kind === 'price' && c.source.includes('selling_price_aed'))).toBe(true);
    }
  });

  it('follows a price change in the catalogue (nothing is hardcoded)', async () => {
    const p = (await call('POST', api('/products'), owner, { sku: 'MKT-1', name: 'Planner Test Speaker', sellingPriceAed: 120 })).json();
    expect((await call('POST', api('/marketing/plan'), owner, { productId: p.id })).json().plan.copyVariants[0].primaryText).toContain('AED 120.00');
    await call('PATCH', api(`/products/${p.id}`), owner, { sellingPriceAed: 135 });
    const after = (await call('POST', api('/marketing/plan'), owner, { productId: p.id })).json();
    expect(after.plan.copyVariants[0].primaryText).toContain('AED 135.00');
    expect(JSON.stringify(after.plan.copyVariants)).not.toContain('120.00');
  });

  it('every generated variant passes the same claim check that gates approval', async () => {
    for (const sku of ['NX-LED-001', 'NX-BTL-002', 'NX-MSG-003', 'NX-ORG-004', 'NX-CAM-005']) {
      const res = (await plan(sku)).json();
      for (const v of res.plan.copyVariants) {
        const a = analyzeClaims(`${v.headline} ${v.primaryText}`, { name: res.product.name, category: res.product.category, description: 'Sample product for the demo workspace', priceAed: res.product.priceAed });
        expect(a.ok, `${sku} ${v.name}: ${JSON.stringify(a.issues)}`).toBe(true);
      }
    }
  });

  it('never invents claims: no discounts, delivery, guarantees, superlatives, scarcity or health claims', async () => {
    const forbidden = /\b(discount|sale|off|free delivery|free shipping|guarantee|warranty|best|cheapest|#1|limited|hurry|in stock|cure|certified|waterproof|premium)\b/i;
    for (const sku of ['NX-LED-001', 'NX-BTL-002', 'NX-MSG-003']) {
      const res = (await plan(sku)).json();
      for (const v of res.plan.copyVariants) expect(`${v.headline} ${v.primaryText}`, `${sku} ${v.name}`).not.toMatch(forbidden);
      for (const b of res.plan.creativeBriefs) expect(b).not.toMatch(/\b(discount|sale|free delivery|guarantee|best|cheapest|limited)\b/i);
    }
  });

  it('uses the product description only as its own variant, word for word', async () => {
    const p = (await call('POST', api('/products'), owner, { sku: 'MKT-2', name: 'Desc Kettle', sellingPriceAed: 99, category: 'Kitchen' })).json();
    await t.db.query("UPDATE products SET description = 'Boils one litre in three minutes.' WHERE id = $1", [p.id]);
    const res = (await call('POST', api('/marketing/plan'), owner, { productId: p.id })).json();
    const v = res.plan.copyVariants.find((x: { name: string }) => x.name === 'From the product description');
    expect(v.primaryText).toContain('Boils one litre in three minutes.');
    expect(v.claims).toContainEqual(expect.objectContaining({ kind: 'description', source: 'products.description' }));
    const others = res.plan.copyVariants.filter((x: { name: string }) => x.name !== 'From the product description');
    expect(others.every((x: { primaryText: string }) => !x.primaryText.includes('Boils'))).toBe(true);
  });

  it('does not leak costs, margins or supplier names into copy or briefs', async () => {
    const lamp = await productId('NX-LED-001');
    const econ = (await call('GET', api(`/products/${lamp}/economics`), owner)).json();
    const secrets = [econ.costs.landedCostAed, econ.costs.grossProfitAed, econ.costs.productCostAed, econ.costs.breakEvenCpaAed].map((n: number) => n.toFixed(2));
    const res = (await plan('NX-LED-001')).json();
    const publicText = JSON.stringify([res.plan.copyVariants, res.plan.creativeBriefs]);
    for (const s of secrets) expect(publicText).not.toContain(s);
    expect(publicText).not.toContain(econ.quote.supplierName);
  });

  it('takes break-even CPA and margin from the existing product economics, and bases the budget on them', async () => {
    const lamp = await productId('NX-LED-001');
    const econ = (await call('GET', api(`/products/${lamp}/economics`), owner)).json();
    const res = (await plan('NX-LED-001')).json();
    expect(res.economics.breakEvenCpaAed).toBe(econ.costs.breakEvenCpaAed);
    expect(res.economics.grossMarginPct).toBe(econ.costs.grossMarginPct);
    const expectedDaily = Math.min(500, Math.max(30, Math.round((econ.costs.breakEvenCpaAed * 3) / 10) * 10));
    expect(res.plan.budget).toMatchObject({ dailyAed: expectedDaily, durationDays: 14, totalCapAed: expectedDaily * 14 });
    expect(res.plan.budget.rationale).toContain(`${econ.costs.breakEvenCpaAed.toFixed(2)}`);
  });
});

describe('risk warnings, assumptions and missing information', () => {
  it('flags unknown profitability and uses a small test budget when there is no supplier quote', async () => {
    const res = (await plan('NX-CAM-005')).json();
    expect(res.economics).toBeNull();
    expect(res.plan.risks[0]).toMatchObject({ severity: 'high', code: 'unknown_profitability' });
    expect(res.plan.budget.dailyAed).toBe(50);
    expect(res.plan.missingInformation.join(' ')).toContain('No supplier quote');
  });

  it('warns when the estimated CPA is above break-even', async () => {
    const p = (await call('POST', api('/products'), owner, { sku: 'MKT-3', name: 'Thin Margin Gadget', sellingPriceAed: 60 })).json();
    const sup = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 LIMIT 1', [ws])).rows[0].id;
    await call('POST', api(`/products/${p.id}/quotes`), owner, { supplierId: sup, unitPrice: 8, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4, dutyRate: 0.05, clearanceHandlingPerUnitAed: 1 });
    const res = (await call('POST', api('/marketing/plan'), owner, { productId: p.id })).json();
    const codes = res.plan.risks.map((r: { code: string }) => r.code);
    expect(codes.some((c: string) => ['negative_unit_economics', 'cpa_above_breakeven', 'thin_margin'].includes(c))).toBe(true);
    expect(res.plan.risks.find((r: { severity: string }) => r.severity === 'high')).toBeTruthy();
  });

  it('lists explicit assumptions and what is missing, including things it cannot know', async () => {
    const res = (await plan('NX-LED-001')).json();
    expect(res.plan.assumptions.join(' ')).toMatch(/planning assumptions of AED 1\.00 per click and a 3\.0% click-to-order rate/);
    expect(res.plan.assumptions.join(' ')).toContain('Nothing is published or spent');
    const missing = res.plan.missingInformation.join(' ');
    expect(missing).toContain('Stock levels are not recorded');
    expect(missing).toContain('Delivery coverage');
    expect(missing).toContain('no Meta account data');
  });

  it('proposes an audience with its rationale and says the interests are heuristics, not Meta data', async () => {
    const res = (await plan('NX-LED-001')).json();
    expect(res.plan.audience).toMatchObject({ ageMin: 25, ageMax: 54, genders: ['all'] });
    expect(res.plan.audience.interests).toContain('Home office');
    expect(res.plan.audience.rationale).toContain('not Meta audience data');
  });

  it('proposes a ready-to-create campaign starting tomorrow and ending after the planned duration', async () => {
    const res = (await plan('NX-LED-001', { durationDays: 7 })).json();
    const start = new Date(`${res.proposal.startDate}T00:00:00Z`).getTime();
    expect(start).toBeGreaterThan(Date.now());
    expect((new Date(`${res.proposal.endDate}T00:00:00Z`).getTime() - start) / 86_400_000).toBe(6);
    expect(res.proposal.totalBudgetCapAed).toBe(res.proposal.dailyBudgetAed * 7);
  });

  it('respects a requested budget, and clamps the plan to the workspace limits', async () => {
    expect((await plan('NX-LED-001', { dailyBudgetAed: 80, durationDays: 10 })).json().plan.budget).toMatchObject({ dailyAed: 80, totalCapAed: 800 });
    await call('PATCH', api('/marketing/settings'), owner, { maxCampaignDailyAed: 60, maxCampaignTotalAed: 600 });
    const clamped = (await plan('NX-LED-001', { dailyBudgetAed: 300 })).json();
    expect(clamped.plan.budget.dailyAed).toBe(60);
    expect(clamped.plan.budget.totalCapAed).toBeLessThanOrEqual(600);
    expect(clamped.plan.risks.map((r: { code: string }) => r.code)).toContain('budget_clamped');
    await call('PATCH', api('/marketing/settings'), owner, { maxCampaignDailyAed: 500, maxCampaignTotalAed: 10000 });
  });
});

describe('planner input rules, isolation and permissions', () => {
  it('shortens product names that are longer than the headline limit and says so', async () => {
    const p = (await call('POST', api('/products'), owner, { sku: 'MKT-4', name: 'Extra Long Product Name For The Headline Limit Test 2000ml', sellingPriceAed: 50 })).json();
    const res = (await call('POST', api('/marketing/plan'), owner, { productId: p.id })).json();
    for (const v of res.plan.copyVariants) expect(v.headline.length).toBeLessThanOrEqual(40);
    expect(res.plan.missingInformation.join(' ')).toContain('shortened name');
  });

  it('refuses archived and rejected products, and validates the request', async () => {
    const a = (await call('POST', api('/products'), owner, { sku: 'MKT-5', name: 'Archived Thing', sellingPriceAed: 10 })).json();
    await call('POST', api(`/products/${a.id}/archive`), owner);
    expect((await call('POST', api('/marketing/plan'), owner, { productId: a.id })).statusCode).toBe(409);
    const r = (await call('POST', api('/products'), owner, { sku: 'MKT-6', name: 'Rejected Thing', sellingPriceAed: 10, status: 'rejected' })).json();
    expect((await call('POST', api('/marketing/plan'), owner, { productId: r.id })).statusCode).toBe(409);
    expect((await call('POST', api('/marketing/plan'), owner, { productId: 'nope' })).statusCode).toBe(400);
    expect((await call('POST', api('/marketing/plan'), owner, { productId: await productId('NX-LED-001'), objective: 'world-domination' })).statusCode).toBe(400);
    expect((await call('POST', api('/marketing/plan'), owner, { productId: await productId('NX-LED-001'), durationDays: 0 })).statusCode).toBe(400);
  });

  it('another client cannot plan with this workspace or its products', async () => {
    const lamp = await productId('NX-LED-001');
    expect((await call('POST', api('/marketing/plan'), other, { productId: lamp })).statusCode).toBe(404);
    expect((await call('POST', `/api/w/${otherWs}/marketing/plan`, other, { productId: lamp })).statusCode).toBe(404);
  });

  it('a viewer cannot plan; an operator can', async () => {
    const lamp = await productId('NX-LED-001');
    expect((await call('POST', api('/marketing/plan'), viewer, { productId: lamp })).statusCode).toBe(403);
    expect((await call('POST', api('/marketing/plan'), operator, { productId: lamp })).statusCode).toBe(200);
  });

  it('the planner interface can be used directly and drops any variant that would fail the claim check', async () => {
    const planner = new MockCampaignPlanner();
    const input: PlannerInput = {
      objective: 'sales', economics: null, assumptions: { adCostPerClickAed: 1, conversionRate: 0.03 }, request: {}, availableStock: null,
      product: { id: 'p1', sku: 'S', name: 'Best Sale Lamp', category: 'Home office', description: null, priceAed: 50, status: 'approved' },
    };
    const res = await planner.plan(input);
    // "Best" and "Sale" appear in the product's own name, so they count as supported by the catalogue.
    expect(res.copyVariants.length).toBeGreaterThan(0);
    const unsupported: PlannerInput = { ...input, product: { ...input.product, name: 'Lamp', category: 'Free delivery deals' } };
    const res2 = await planner.plan(unsupported);
    for (const v of res2.copyVariants) expect(analyzeClaims(`${v.headline} ${v.primaryText}`, { name: 'Lamp', category: 'Free delivery deals', description: null, priceAed: 50 }).ok).toBe(true);
  });

  it('reflects stock when it is known: out of stock is a high risk', async () => {
    const res = await new MockCampaignPlanner().plan({
      objective: 'sales', economics: null, assumptions: { adCostPerClickAed: 1, conversionRate: 0.03 }, request: {}, availableStock: 0,
      product: { id: 'p1', sku: 'S', name: 'Lamp', category: null, description: null, priceAed: 50, status: 'approved' },
    });
    expect(res.risks[0]).toMatchObject({ severity: 'high', code: 'out_of_stock' });
    expect(res.missingInformation.join(' ')).not.toContain('Stock levels are not recorded');
  });
});
