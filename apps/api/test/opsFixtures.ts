import type { TestCtx } from './helpers.js';

export interface OpsFixtures {
  ws: string;
  otherWs: string;
  owner: string;
  admin: string;
  operator: string;
  viewer: string;
  other: string;
  adminId: string;
  operatorId: string;
  /** Three products, each with stock already received. */
  p: { lamp: { id: string; price: number }; mug: { id: string; price: number }; scarce: { id: string; price: number } };
  call: (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown, headers?: Record<string, string>) => Promise<{ statusCode: number; body: string; json: () => any }>;
  api: (path: string) => string;
  stock: (productId: string) => Promise<{ on_hand: number; reserved: number }>;
  /** Creates a draft order and returns its id. */
  order: (lines: [string, number][], over?: Record<string, unknown>, token?: string) => Promise<string>;
  /** Walks an order through the given statuses. */
  advance: (orderId: string, ...to: string[]) => Promise<void>;
  movements: (orderId: string) => Promise<{ kind: string; quantity: number }[]>;
}

export async function setupOps(t: TestCtx): Promise<OpsFixtures> {
  const ws = t.seed.workspaces.demo;
  const otherWs = t.seed.workspaces.other;
  const owner = await t.login('owner@nexa.demo');
  const viewer = await t.login('viewer@nexa.demo');
  const other = await t.login('owner@other.demo');
  const a = await t.addMember('admin@nexa.demo', 'admin');
  const o = await t.addMember('ops@nexa.demo', 'operator');
  const admin = await t.login('admin@nexa.demo');
  const operator = await t.login('ops@nexa.demo');
  const api = (path: string) => `/api/w/${ws}${path}`;
  const call: OpsFixtures['call'] = (method, url, token, payload, headers) => t.app.inject({ method, url, headers: { ...t.auth(token), ...headers }, payload: payload as object | undefined });

  const mk = async (sku: string, name: string, price: number, onHand: number) => {
    const res = await call('POST', api('/products'), owner, { sku, name, sellingPriceAed: price, description: `${name} description` });
    if (res.statusCode !== 201) throw new Error(`product create failed: ${res.body}`);
    const id = res.json().id as string;
    const adj = await call('POST', api(`/inventory/${id}/adjust`), owner, { delta: onHand, reason: 'Opening stock for test' });
    if (adj.statusCode !== 200) throw new Error(`stock failed: ${adj.body}`);
    return { id, price };
  };
  const p = { lamp: await mk('T-LAMP', 'Test Lamp', 100, 50), mug: await mk('T-MUG', 'Test Mug', 25.5, 20), scarce: await mk('T-SCARCE', 'Scarce Item', 40, 3) };

  const order: OpsFixtures['order'] = async (lines, over = {}, token = owner) => {
    const res = await call('POST', api('/orders'), token, {
      customerName: 'Test Customer', customerPhone: '050 123 4567', deliveryAddress: 'Villa 1, Street 2, Dubai', deliveryEmirate: 'Dubai',
      items: lines.map(([productId, quantity]) => ({ productId, quantity })), ...over,
    });
    if (res.statusCode !== 201 && res.statusCode !== 200) throw new Error(`order create failed: ${res.body}`);
    return res.json().order.id as string;
  };
  const advance: OpsFixtures['advance'] = async (orderId, ...to) => {
    for (const status of to) {
      const res = await call('POST', api(`/orders/${orderId}/transition`), owner, { to: status });
      if (res.statusCode !== 200) throw new Error(`transition to ${status} failed: ${res.body}`);
    }
  };
  const stock: OpsFixtures['stock'] = async (id) => (await t.db.query('SELECT on_hand, reserved FROM inventory_items WHERE workspace_id = $1 AND product_id = $2', [ws, id])).rows[0];
  const movements: OpsFixtures['movements'] = async (orderId) => (await t.db.query('SELECT kind, quantity FROM inventory_movements WHERE order_id = $1 ORDER BY created_at, id', [orderId])).rows;

  return { ws, otherWs, owner, admin, operator, viewer, other, adminId: a.id, operatorId: o.id, p, call, api, stock, order, advance, movements };
}
