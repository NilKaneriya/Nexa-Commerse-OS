import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let tok: string;
let ws: string;
let supplierId: string;
const base = () => `/api/w/${ws}`;

beforeAll(async () => {
  t = await createTestCtx();
  tok = await t.login('owner@nexa.demo');
  ws = t.seed.workspaces.demo;
  supplierId = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 ORDER BY name LIMIT 1', [ws])).rows[0].id;
});
afterAll(() => t.close());

const call = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
  t.app.inject({ method, url, headers: t.auth(tok), payload: payload as object | undefined });

describe('products API', () => {
  let productId: string;

  it('creates a product and rejects a duplicate SKU with 409', async () => {
    const res = await call('POST', `${base()}/products`, { sku: 'T-100', name: 'Test Gadget', sellingPriceAed: 89 });
    expect(res.statusCode).toBe(201);
    productId = res.json().id;
    const dup = await call('POST', `${base()}/products`, { sku: 'T-100', name: 'Again', sellingPriceAed: 10 });
    expect(dup.statusCode).toBe(409);
  });

  it('validates input on the backend', async () => {
    const res = await call('POST', `${base()}/products`, { sku: '', name: 'x', sellingPriceAed: -5 });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues.length).toBeGreaterThan(0);
  });

  it('refuses economics until a quote exists', async () => {
    const res = await call('GET', `${base()}/products/${productId}/economics`);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('no_quote');
  });

  it('computes economics from a quote and echoes assumptions', async () => {
    const q = await call('POST', `${base()}/products/${productId}/quotes`, {
      supplierId, unitPrice: 5, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4, dutyRate: 0.05,
      clearanceHandlingPerUnitAed: 1, leadTimeDays: 14, quality: 'verified',
    });
    expect(q.statusCode).toBe(201);

    const res = await call('GET', `${base()}/products/${productId}/economics?adCostPerClickAed=1.2&conversionRate=0.02`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // Same hand-calculated example as packages/shared/src/calc.test.ts
    expect(body.costs.landedCostAed).toBe(24.48);
    expect(body.costs.grossProfitAed).toBe(39.61);
    expect(body.costs.breakEvenCpaAed).toBe(32.45);
    expect(body.costs.estimatedCpaAed).toBe(60);
    expect(body.assumptions.conversionRate).toBe(0.02);
    expect(body.score.caveats.join(' ')).toContain('does not predict');
  });

  it('rejects out-of-range assumptions', async () => {
    const res = await call('GET', `${base()}/products/${productId}/economics?returnRate=3`);
    expect(res.statusCode).toBe(400);
  });

  it('stores a score snapshot and surfaces it in the list and detail views', async () => {
    const ev = await call('POST', `${base()}/products/${productId}/evidence`, { kind: 'search_volume', label: 'Test evidence', strength: 0.6, quality: 'estimate' });
    expect(ev.statusCode).toBe(201);
    const snap = await call('POST', `${base()}/products/${productId}/score`, {});
    expect(snap.statusCode).toBe(200);
    const list = (await call('GET', `${base()}/products`)).json().products;
    const row = list.find((p: { id: string }) => p.id === productId);
    expect(row.latestScore.total).toBe(snap.json().score.total);
    const detail = (await call('GET', `${base()}/products/${productId}`)).json();
    expect(detail.scoreHistory).toHaveLength(1);
    expect(detail.quotes[0].supplierName).toBeTruthy();
  });

  it('picks the cheapest landed-cost quote when none is specified', async () => {
    const bottleId = (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku = 'NX-BTL-002'", [ws])).rows[0].id;
    const res = (await call('GET', `${base()}/products/${bottleId}/economics`)).json();
    const all = (await call('GET', `${base()}/products/${bottleId}`)).json().quotes;
    expect(all).toHaveLength(2);
    for (const q of all) {
      const other = (await call('GET', `${base()}/products/${bottleId}/economics?quoteId=${q.id}`)).json();
      expect(res.costs.landedCostAed).toBeLessThanOrEqual(other.costs.landedCostAed);
    }
  });

  it('compares 2 to 5 products and rejects other counts', async () => {
    const ids = (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku IN ('NX-LED-001','NX-MSG-003')", [ws])).rows.map((r) => r.id);
    const ok = await call('GET', `${base()}/products/compare?ids=${ids.join(',')}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().items).toHaveLength(2);
    expect((await call('GET', `${base()}/products/compare?ids=${ids[0]}`)).statusCode).toBe(400);
  });

  it('labels weak data: the product with no quote or evidence is insufficient_data in the overview alerts', async () => {
    const ov = (await call('GET', `${base()}/overview`)).json();
    expect(ov.alerts.some((a: { message: string }) => a.message.includes('NX-CAM-005') && a.message.includes('no supplier quote'))).toBe(true);
    expect(ov.plannedModules.map((m: { key: string }) => m.key)).not.toContain('orders');
    expect(ov.integrations.every((i: { mode: string }) => ['mock', 'live', 'disabled'].includes(i.mode))).toBe(true);
  });
});
