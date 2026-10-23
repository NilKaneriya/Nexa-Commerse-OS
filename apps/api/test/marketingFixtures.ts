import type { TestCtx } from './helpers.js';

export const plusDays = (n: number) => new Date(Date.now() + 4 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);

export interface MarketingFixtures {
  ws: string;
  otherWs: string;
  owner: string;
  admin: string;
  operator: string;
  viewer: string;
  other: string;
  healthy: { id: string; name: string; price: number };
  call: (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown) => Promise<{ statusCode: number; body: string; json: () => any }>;
  api: (path: string) => string;
  /** Creates a draft, submits, approves and (optionally) activates. Returns the campaign id. */
  campaign: (over?: Record<string, unknown>, upTo?: 'draft' | 'approved' | 'active') => Promise<string>;
}

export async function setupMarketing(t: TestCtx): Promise<MarketingFixtures> {
  const ws = t.seed.workspaces.demo;
  const otherWs = t.seed.workspaces.other;
  const owner = await t.login('owner@nexa.demo');
  const viewer = await t.login('viewer@nexa.demo');
  const other = await t.login('owner@other.demo');
  await t.addMember('admin@nexa.demo', 'admin');
  await t.addMember('ops@nexa.demo', 'operator');
  const admin = await t.login('admin@nexa.demo');
  const operator = await t.login('ops@nexa.demo');
  const api = (path: string) => `/api/w/${ws}${path}`;
  const call: MarketingFixtures['call'] = (method, url, token, payload) => t.app.inject({ method, url, headers: t.auth(token), payload: payload as object | undefined });

  const p = (await call('POST', api('/products'), owner, { sku: 'HLTH-1', name: 'Healthy Margin Mug', sellingPriceAed: 200 })).json();
  const sup = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 LIMIT 1', [ws])).rows[0].id;
  await call('POST', api(`/products/${p.id}/quotes`), owner, { supplierId: sup, unitPrice: 5, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4, dutyRate: 0.05, clearanceHandlingPerUnitAed: 1 });
  const healthy = { id: p.id as string, name: 'Healthy Margin Mug', price: 200 };

  const campaign: MarketingFixtures['campaign'] = async (over = {}, upTo = 'active') => {
    const res = await call('POST', api('/campaigns'), owner, {
      name: 'Metrics test', objective: 'sales', productId: healthy.id, dailyBudgetAed: 100, totalBudgetCapAed: 1400, startDate: plusDays(1), endDate: plusDays(14),
      audience: { name: 'Mug shoppers', interests: ['Coffee'], locations: ['Dubai'] },
      creatives: [{ name: 'Price', headline: healthy.name, primaryText: `${healthy.name} for AED ${healthy.price.toFixed(2)} (VAT included).`, callToAction: 'SHOP_NOW' }], ...over,
    });
    if (res.statusCode !== 201) throw new Error(`campaign create failed: ${res.body}`);
    const id = res.json().campaign.id as string;
    if (upTo === 'draft') return id;
    for (const [label, r] of [['submit', await call('POST', api(`/campaigns/${id}/submit`), owner)], ['approve', await call('POST', api(`/campaigns/${id}/approve`), admin, { acknowledgeRisks: true })]] as const) {
      if (r.statusCode !== 200) throw new Error(`${label} failed: ${r.body}`);
    }
    if (upTo === 'approved') return id;
    const act = await call('POST', api(`/campaigns/${id}/activate`), admin);
    if (act.statusCode !== 200) throw new Error(`activate failed: ${act.body}`);
    return id;
  };

  return { ws, otherWs, owner, admin, operator, viewer, other, healthy, call, api, campaign };
}
