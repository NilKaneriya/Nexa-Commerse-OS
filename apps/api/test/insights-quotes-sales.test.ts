import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupInsights, type InsightsFx } from './insightsFixtures.js';

let t: TestCtx;
let f: InsightsFx;

beforeAll(async () => { t = await createTestCtx(); f = await setupInsights(t); });
afterAll(() => t.close());

const dubai = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });

describe('GET /quotes (comparison)', () => {
  it('computes landed cost, margin and break-even with the same numbers as the economics endpoint', async () => {
    const w = await f.fresh();
    const p = await w.product('Q-1', 150);
    const s1 = await w.supplier('Alpha Trading');
    const s2 = await w.supplier('Beta Sourcing');
    const qv = await w.quote(p, s1, { quality: 'verified', unitPrice: 12, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4.5, dutyRate: 0.05, clearanceHandlingPerUnitAed: 1.25, leadTimeDays: 12, notes: 'Signed' });
    const qe = await w.quote(p, s2, { quality: 'estimate', unitPrice: 30, currency: 'AED', fxToAed: 1, intlShippingPerUnitAed: 0 });
    const qa = await w.quote(p, s2, { quality: 'assumption', unitPrice: 9, currency: 'CNY', fxToAed: 0.5, intlShippingPerUnitAed: 2 });

    const res = await f.call('GET', w.api('/quotes'), f.owner);
    expect(res.statusCode).toBe(200);
    const { quotes } = res.json();
    expect(quotes).toHaveLength(3);
    for (const id of [qv, qe, qa]) {
      const row = quotes.find((q: { id: string }) => q.id === id);
      const econ = (await f.call('GET', w.api(`/products/${p}/economics?quoteId=${id}`), f.owner)).json();
      expect(row.landedCostAed).toBe(econ.costs.landedCostAed);
      expect(row.marginAed).toBe(econ.costs.grossProfitAed);
      expect(row.marginPct).toBe(econ.costs.grossMarginPct);
      expect(row.breakEvenCpaAed).toBe(econ.costs.breakEvenCpaAed);
    }
    const v = quotes.find((q: { id: string }) => q.id === qv);
    expect(v).toMatchObject({
      productId: p, productName: 'Product Q-1', productSku: 'Q-1', productPriceAed: 150, supplierId: s1, supplierName: 'Alpha Trading', quality: 'verified', unitPrice: 12, currency: 'USD',
      fxToAed: 3.6725, leadTimeDays: 12, intlShippingPerUnitAed: 4.5, shippingEntered: true, dutyRate: 0.05, clearanceHandlingPerUnitAed: 1.25, verification: 'verified', basis: 'Verified quotation', notes: 'Signed',
    });
    expect(v.landedCostAed).toBe(Math.round(((12 * 3.6725 + 4.5) * 1.05 + 1.25) * 100) / 100);
    expect(typeof v.quotedAt).toBe('string');
    expect(quotes.find((q: { id: string }) => q.id === qe)).toMatchObject({ shippingEntered: false, verification: 'unverified', basis: 'Estimated quotation', leadTimeDays: null, notes: null });
    expect(quotes.find((q: { id: string }) => q.id === qa)).toMatchObject({ verification: 'unverified', basis: 'Assumption (not a quotation)' });
  });

  it('filters by product and by supplier, and rejects a malformed id', async () => {
    const w = await f.fresh();
    const a = await w.product('F-A');
    const b = await w.product('F-B');
    const s1 = await w.supplier();
    const s2 = await w.supplier();
    await w.quote(a, s1);
    await w.quote(a, s2);
    await w.quote(b, s1);
    const q = async (qs: string) => (await f.call('GET', w.api(`/quotes${qs}`), f.owner)).json().quotes as { productId: string; supplierId: string }[];
    expect(await q('')).toHaveLength(3);
    expect((await q(`?productId=${a}`)).map((x) => x.productId)).toEqual([a, a]);
    expect((await q(`?supplierId=${s1}`)).map((x) => x.supplierId)).toEqual([s1, s1]);
    expect(await q(`?productId=${a}&supplierId=${s2}`)).toHaveLength(1);
    expect(await q(`?productId=${randomId()}`)).toEqual([]);
    expect((await f.call('GET', w.api('/quotes?productId=nope'), f.owner)).statusCode).toBe(400);
  });

  it('leaves out archived products, is workspace scoped, and viewers can read', async () => {
    const w = await f.fresh();
    const keep = await w.product('K-1');
    const gone = await w.product('K-2');
    const s = await w.supplier();
    await w.quote(keep, s);
    await w.quote(gone, s);
    await f.call('POST', w.api(`/products/${gone}/archive`), f.owner);
    const rows = (await f.call('GET', w.api('/quotes'), f.viewer)).json().quotes;
    expect(rows.map((r: { productId: string }) => r.productId)).toEqual([keep]);
    // foreign workspace: refused, and the same quote never shows in another workspace's list
    expect((await f.call('GET', w.api('/quotes'), f.other)).statusCode).toBe(404);
    const w2 = await f.fresh();
    expect((await f.call('GET', w2.api('/quotes'), f.owner)).json().quotes).toEqual([]);
    expect((await f.call('GET', w2.api(`/quotes?productId=${keep}`), f.owner)).json().quotes).toEqual([]);
  });
});

const randomId = () => '00000000-0000-4000-8000-000000000001';

describe('GET /products: additive economics fields', () => {
  it('adds economics, latestEvidenceAt, hasVerifiedQuote and supplierStatus without removing anything', async () => {
    const w = await f.fresh();
    const none = await w.product('L-NONE', 80);
    const unver = await w.product('L-UNV', 120);
    const ver = await w.product('L-VER', 200);
    const s = await w.supplier();
    await w.quote(unver, s, { quality: 'estimate', unitPrice: 20, intlShippingPerUnitAed: 0 });
    await w.quote(ver, s, { quality: 'verified', unitPrice: 30, intlShippingPerUnitAed: 6 });
    await w.quote(ver, s, { quality: 'estimate', unitPrice: 9, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 1 });
    await w.evidence(ver);

    const res = await f.call('GET', w.api('/products'), f.viewer);
    expect(res.statusCode).toBe(200);
    const byId = Object.fromEntries(res.json().products.map((p: { id: string }) => [p.id, p]));

    for (const p of Object.values(byId) as any[]) {
      for (const k of ['id', 'sku', 'name', 'category', 'description', 'sellingPriceAed', 'status', 'competitionLevel', 'competitionQuality', 'createdAt', 'updatedAt', 'archivedAt', 'quoteCount', 'evidenceCount', 'latestScore']) {
        expect(p, k).toHaveProperty(k);
      }
    }
    expect(byId[none]).toMatchObject({ economics: null, latestEvidenceAt: null, hasVerifiedQuote: false, supplierStatus: 'none', quoteCount: 0 });
    expect(byId[unver]).toMatchObject({ hasVerifiedQuote: false, supplierStatus: 'unverified', quoteCount: 1 });
    expect(byId[unver].economics).toMatchObject({ basis: 'estimate', shippingEntered: false });
    expect(byId[ver]).toMatchObject({ hasVerifiedQuote: true, supplierStatus: 'verified', quoteCount: 2, evidenceCount: 1 });
    expect(Date.parse(byId[ver].latestEvidenceAt)).toBeGreaterThan(Date.now() - 60_000);

    // economics equals the product page's default economics (cheapest landed cost)
    for (const id of [unver, ver]) {
      const econ = (await f.call('GET', w.api(`/products/${id}/economics`), f.owner)).json();
      expect(byId[id].economics).toEqual({
        landedCostAed: econ.costs.landedCostAed, marginPct: econ.costs.grossMarginPct, breakEvenCpaAed: econ.costs.breakEvenCpaAed,
        basis: econ.quote.quality, shippingEntered: econ.quote.intlShippingPerUnitAed > 0,
      });
    }
    // the cheaper estimate (USD 9 ~ AED 33 + shipping) beats the verified AED 30 + 6 shipping? compare to the endpoint, not to our own guess
    expect(['verified', 'estimate']).toContain(byId[ver].economics.basis);
  });

  it('is workspace scoped', async () => {
    const w = await f.fresh();
    const p = await w.product('ISO-L');
    await w.quote(p, await w.supplier(), { quality: 'verified' });
    const other = (await f.call('GET', `/api/w/${t.seed.workspaces.other}/products`, f.other)).json().products;
    expect(other.map((x: { id: string }) => x.id)).not.toContain(p);
    expect(other.every((x: { sku: string }) => x.sku !== 'ISO-L')).toBe(true);
    expect((await f.call('GET', w.api('/products'), f.other)).statusCode).toBe(404);
  });
});

describe('GET /sales/report', () => {
  it('zero-fills one row per Dubai day, defaults to 30 days and validates the range', async () => {
    const w = await f.fresh();
    const def = (await f.call('GET', w.api('/sales/report'), f.owner)).json();
    expect(def.days).toBe(30);
    expect(def.series).toHaveLength(30);
    expect(def.to).toBe(dubai());
    expect(def.from).toBe(dubai(-29));
    expect(def.series[0].date).toBe(def.from);
    expect(def.series[29].date).toBe(def.to);
    expect(def.series.every((s: any) => s.orders === 0 && s.revenueAed === 0 && s.demoOrders === 0 && s.demoRevenueAed === 0)).toBe(true);
    expect(def.totals).toEqual({ orders: 0, revenueAed: 0, demoOrders: 0, demoRevenueAed: 0, deliveredOrders: 0, cancelledOrders: 0, averageOrderAed: null });
    expect(def.byProduct).toEqual([]);
    const seven = (await f.call('GET', w.api('/sales/report?days=7'), f.owner)).json();
    expect(seven.series).toHaveLength(7);
    for (const bad of ['0', '91', 'abc', '-1']) expect((await f.call('GET', w.api(`/sales/report?days=${bad}`), f.owner)).statusCode, bad).toBe(400);
    expect((await f.call('GET', w.api('/sales/report?days=90'), f.owner)).json().series).toHaveLength(90);
    // dates are consecutive
    const dates = def.series.map((s: { date: string }) => s.date);
    expect(new Set(dates).size).toBe(30);
    expect([...dates].sort()).toEqual(dates);
  });

  it('splits real from demo/test, ignores draft and cancelled, and buckets by Dubai date', async () => {
    const w = await f.fresh();
    const p = await w.product('R-1');
    await w.order(p, { total: 100 });                                                     // today, real
    await w.order(p, { total: 250, status: 'delivered' });                                // today, real, delivered
    await w.order(p, { total: 40, source: 'store_demo', customer: 'Sample' });            // demo (store_demo)
    await w.order(p, { total: 60, customer: 'Walk-in (demo)' });                          // demo (name)
    await w.order(p, { total: 999, status: 'draft' });                                    // ignored
    await w.order(p, { total: 888, status: 'cancelled' });                                // ignored in revenue, counted as cancelled
    await w.order(p, { total: 70, createdAt: `${dubai(-2)}T12:00:00+04:00` });             // two days ago
    // Dubai-midnight boundary: 23:30 Dubai yesterday is 19:30 UTC the same day; must land on yesterday's Dubai date
    await w.order(p, { total: 30, createdAt: `${dubai(-1)}T23:30:00+04:00` });
    await w.order(p, { total: 5000, createdAt: `${dubai(-45)}T12:00:00+04:00` });         // outside a 30 day window

    const r = (await f.call('GET', w.api('/sales/report?days=30'), f.owner)).json();
    const day = (d: string) => r.series.find((s: { date: string }) => s.date === d);
    expect(day(dubai())).toEqual({ date: dubai(), orders: 2, revenueAed: 350, demoOrders: 2, demoRevenueAed: 100 });
    expect(day(dubai(-1))).toMatchObject({ orders: 1, revenueAed: 30 });
    expect(day(dubai(-2))).toMatchObject({ orders: 1, revenueAed: 70 });
    expect(r.totals).toEqual({ orders: 4, revenueAed: 450, demoOrders: 2, demoRevenueAed: 100, deliveredOrders: 1, cancelledOrders: 1, averageOrderAed: 112.5 });
    const wide = (await f.call('GET', w.api('/sales/report?days=90'), f.owner)).json();
    expect(wide.totals.orders).toBe(5);
    expect(wide.totals.revenueAed).toBe(5450);
    expect(r.notes.length).toBeGreaterThan(0);
  });

  it('byProduct covers real orders only, sorted by revenue, top 10', async () => {
    const w = await f.fresh();
    const a = await w.product('BP-A', 50);
    const b = await w.product('BP-B', 50);
    await w.order(a, { total: 200, quantity: 2 });
    await w.order(a, { total: 100, quantity: 1 });
    await w.order(b, { total: 500, quantity: 5 });
    await w.order(b, { total: 9999, source: 'store_demo', customer: 'Sample' });
    await w.order(a, { total: 9999, customer: 'Test (demo)' });
    await w.order(b, { total: 777, status: 'cancelled' });
    const r = (await f.call('GET', w.api('/sales/report'), f.owner)).json();
    expect(r.byProduct).toEqual([
      { productId: b, name: 'Product BP-B', units: 5, revenueAed: 500 },
      { productId: a, name: 'Product BP-A', units: 3, revenueAed: 300 },
    ]);

    const many = await f.fresh();
    for (let i = 0; i < 12; i++) await many.order(await many.product(`M-${i}`), { total: 10 * (i + 1) });
    const top = (await f.call('GET', many.api('/sales/report'), f.owner)).json().byProduct;
    expect(top).toHaveLength(10);
    expect(top[0].revenueAed).toBe(120);
    expect(top[9].revenueAed).toBe(30);
  });

  it('attribution is never available', async () => {
    const w = await f.fresh();
    await w.order(await w.product('AT-1'), { total: 10 });
    const r = (await f.call('GET', w.api('/sales/report'), f.owner)).json();
    expect(r.attribution.available).toBe(false);
    expect(r.attribution.reason).toMatch(/no store conversion tracking/i);
  });

  it('is workspace scoped; viewers can read; strangers are refused', async () => {
    const a = await f.fresh();
    const b = await f.fresh();
    await a.order(await a.product('ISO-S'), { total: 321 });
    expect((await f.call('GET', b.api('/sales/report'), f.owner)).json().totals.orders).toBe(0);
    expect((await f.call('GET', a.api('/sales/report'), f.viewer)).json().totals.revenueAed).toBe(321);
    expect((await f.call('GET', a.api('/sales/report'), f.other)).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: a.api('/sales/report') })).statusCode).toBe(401);
  });
});
