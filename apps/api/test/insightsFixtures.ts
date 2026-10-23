import { randomUUID } from 'node:crypto';
import type { TestCtx } from './helpers.js';

export type Call = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown) => Promise<{ statusCode: number; body: string; json: () => any }>;

export interface InsightsFx {
  t: TestCtx;
  owner: string;
  viewer: string;
  operator: string;
  other: string;
  call: Call;
  /** A brand-new, empty workspace that owner and viewer belong to. Nothing else exists in it. */
  fresh: () => Promise<Ws>;
}

export interface Ws {
  ws: string;
  api: (path: string) => string;
  supplier: (name?: string) => Promise<string>;
  product: (sku: string, price?: number, over?: Record<string, unknown>) => Promise<string>;
  quote: (productId: string, supplierId: string, over?: Record<string, unknown>) => Promise<string>;
  evidence: (productId: string) => Promise<void>;
  score: (productId: string) => Promise<void>;
  campaign: (productId: string, status: string, creatives?: number) => Promise<string>;
  order: (productId: string, over?: { status?: string; source?: string; customer?: string; total?: number; quantity?: number; createdAt?: string; deliveredAt?: string | null }) => Promise<string>;
  setMode: (provider: string, mode: 'mock' | 'live' | 'disabled') => Promise<void>;
  workflow: (token?: string) => Promise<any>;
  stage: (key: string, token?: string) => Promise<any>;
}

export async function setupInsights(t: TestCtx): Promise<InsightsFx> {
  const owner = await t.login('owner@nexa.demo');
  const viewer = await t.login('viewer@nexa.demo');
  const other = await t.login('owner@other.demo');
  await t.addMember('ops-insights@nexa.demo', 'operator');
  const operator = await t.login('ops-insights@nexa.demo');
  const call: Call = (method, url, token, payload) => t.app.inject({ method, url, headers: t.auth(token), payload: payload as object | undefined });
  const userId = async (email: string) => (await t.db.query('SELECT id FROM users WHERE lower(email) = $1', [email])).rows[0].id as string;

  const fresh = async (): Promise<Ws> => {
    const slug = `fresh-${randomUUID().slice(0, 8)}`;
    const ws = (await t.db.query('INSERT INTO workspaces (name, slug) VALUES ($1,$2) RETURNING id', [slug, slug])).rows[0].id as string;
    await t.db.query('INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,$3), ($1,$4,$5)', [ws, await userId('owner@nexa.demo'), 'owner', await userId('viewer@nexa.demo'), 'viewer']);
    await t.db.query('INSERT INTO workspace_marketing_settings (workspace_id) VALUES ($1)', [ws]);
    const api = (p: string) => `/api/w/${ws}${p}`;
    let n = 0;
    const must = async (res: Awaited<ReturnType<Call>>, what: string) => {
      if (res.statusCode >= 300) throw new Error(`${what} failed: ${res.statusCode} ${res.body}`);
      return res.json();
    };
    const w: Ws = {
      ws, api,
      supplier: async (name = `Supplier ${++n}`) => (await must(await call('POST', api('/suppliers'), owner, { name, country: 'China' }), 'supplier')).id,
      product: async (sku, price = 100, over = {}) => (await must(await call('POST', api('/products'), owner, { sku, name: `Product ${sku}`, sellingPriceAed: price, ...over }), 'product')).id,
      quote: async (productId, supplierId, over = {}) =>
        (await must(await call('POST', api(`/products/${productId}/quotes`), owner, { supplierId, unitPrice: 10, currency: 'USD', fxToAed: 3.6725, moq: 10 + ++n, ...over }), 'quote')).id,
      evidence: async (productId) => { await must(await call('POST', api(`/products/${productId}/evidence`), owner, { kind: 'search_trend', label: 'Steady search interest', strength: 0.6, quality: 'estimate' }), 'evidence'); },
      score: async (productId) => { await must(await call('POST', api(`/products/${productId}/score`), owner, {}), 'score'); },
      campaign: async (productId, status, creatives = 0) => {
        const id = (await t.db.query(
          `INSERT INTO campaigns (workspace_id, name, objective, product_id, status, daily_budget_aed, total_budget_cap_aed, start_date, end_date)
           VALUES ($1,$2,'sales',$3,$4,50,500,current_date,current_date + 7) RETURNING id`, [ws, `Campaign ${++n}`, productId, status])).rows[0].id as string;
        for (let i = 0; i < creatives; i++) {
          await t.db.query(`INSERT INTO creatives (workspace_id, campaign_id, name, headline, primary_text) VALUES ($1,$2,$3,'Headline','Primary text')`, [ws, id, `Creative ${i + 1}`]);
        }
        return id;
      },
      order: async (productId, o = {}) => {
        const total = o.total ?? 100;
        const qty = o.quantity ?? 1;
        const status = o.status ?? 'confirmed';
        const id = (await t.db.query(
          `INSERT INTO orders (workspace_id, order_number, status, source, customer_name, customer_phone, customer_phone_norm, delivery_address, delivery_emirate,
                               subtotal_aed, total_aed, cancel_reason, created_at, delivered_at)
           VALUES ($1,$2,$3,$4,$5,'0501234567','+971501234567','Villa 1, Dubai','Dubai',$6,$6,$7,COALESCE($8::timestamptz, now()),$9) RETURNING id`,
          [ws, `X-${++n}-${randomUUID().slice(0, 5)}`, status, o.source ?? 'manual', o.customer ?? 'Real Customer', total, status === 'cancelled' ? 'test' : null, o.createdAt ?? null,
           o.deliveredAt ?? (status === 'delivered' ? new Date().toISOString() : null)])).rows[0].id as string;
        await t.db.query(
          `INSERT INTO order_items (workspace_id, order_id, product_id, sku_snapshot, name_snapshot, unit_price_aed, quantity, line_total_aed)
           VALUES ($1,$2,$3,'SKU','Snapshot name',$4,$5,$6)`, [ws, id, productId, total / qty, qty, total]);
        return id;
      },
      setMode: async (provider, mode) => {
        await t.db.query(
          `INSERT INTO integration_status (workspace_id, provider, mode, status) VALUES ($1,$2,$3,'test') ON CONFLICT (workspace_id, provider) DO UPDATE SET mode = EXCLUDED.mode`, [ws, provider, mode]);
      },
      workflow: async (token = owner) => (await must(await call('GET', api('/workflow'), token), 'workflow')),
      stage: async (key, token = owner) => (await w.workflow(token)).stages.find((s: { key: string }) => s.key === key),
    };
    return w;
  };
  return { t, owner, viewer, operator, other, call, fresh };
}
