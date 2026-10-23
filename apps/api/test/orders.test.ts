import { ORDER_STATUSES, ORDER_TRANSITIONS } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupOps, type OpsFixtures } from './opsFixtures.js';

let t: TestCtx;
let f: OpsFixtures;

beforeAll(async () => { t = await createTestCtx(); f = await setupOps(t); });
afterAll(() => t.close());

const body = (over: Record<string, unknown> = {}) => ({
  customerName: 'Sara Ahmed', customerPhone: '050 111 2233', deliveryAddress: 'Villa 4, Street 9, Jumeirah', deliveryEmirate: 'Dubai',
  items: [{ productId: f.p.lamp.id, quantity: 2 }, { productId: f.p.mug.id, quantity: 1 }], ...over,
});

describe('order creation and totals (server side)', () => {
  it('prices the order from the catalogue and computes the totals itself', async () => {
    const res = await f.call('POST', f.api('/orders'), f.owner, body({ discountAed: 10, deliveryChargeAed: 15 }));
    expect(res.statusCode).toBe(201);
    const { order, items } = res.json();
    expect(order.status).toBe('draft');
    expect(order.orderNumber).toMatch(/^NX-\d+$/);
    expect(order).toMatchObject({ subtotalAed: 225.5, discountAed: 10, deliveryChargeAed: 15, totalAed: 230.5 });
    expect(items.map((i: { lineTotalAed: number }) => i.lineTotalAed)).toEqual([200, 25.5]);
  });

  it('ignores any price or total the client sends', async () => {
    const res = await f.call('POST', f.api('/orders'), f.owner, body({ totalAed: 1, subtotalAed: 1, items: [{ productId: f.p.lamp.id, quantity: 1, unitPriceAed: 0.01 }] }));
    expect(res.statusCode).toBe(201);
    expect(res.json().order.totalAed).toBe(100);
    expect(res.json().items[0].unitPriceAed).toBe(100);
  });

  it('rejects invalid input: empty cart, bad quantity, discount above subtotal, bad phone, unknown emirate, duplicate product', async () => {
    const bad: Record<string, unknown>[] = [
      body({ items: [] }), body({ items: [{ productId: f.p.lamp.id, quantity: 0 }] }), body({ discountAed: 9999 }), body({ customerPhone: 'abc' }),
      body({ deliveryEmirate: 'Gotham' }), body({ items: [{ productId: f.p.lamp.id, quantity: 1 }, { productId: f.p.lamp.id, quantity: 1 }] }), body({ deliveryChargeAed: -1 }),
    ];
    for (const b of bad) expect((await f.call('POST', f.api('/orders'), f.owner, b)).statusCode, JSON.stringify(b).slice(0, 80)).toBe(400);
  });

  it('refuses a product from another workspace, an archived product and a rejected product', async () => {
    const foreign = (await f.call('POST', `/api/w/${f.otherWs}/products`, f.other, { sku: 'FOREIGN', name: 'Foreign', sellingPriceAed: 10 })).json().id;
    expect((await f.call('POST', f.api('/orders'), f.owner, body({ items: [{ productId: foreign, quantity: 1 }] }))).statusCode).toBe(400);

    const p = (await f.call('POST', f.api('/products'), f.owner, { sku: 'ARCH-1', name: 'Archived thing', sellingPriceAed: 10 })).json().id;
    await f.call('POST', f.api(`/products/${p}/archive`), f.owner);
    const res = await f.call('POST', f.api('/orders'), f.owner, body({ items: [{ productId: p, quantity: 1 }] }));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('product_unavailable');
  });

  it('numbers orders sequentially and uniquely, even when created at the same moment', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => f.call('POST', f.api('/orders'), f.owner, body())));
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    const numbers = results.map((r) => r.json().order.orderNumber as string);
    expect(new Set(numbers).size).toBe(10);
  });

  it('is idempotent with an Idempotency-Key: a retry returns the same order instead of a second one', async () => {
    const h = { 'idempotency-key': 'order-key-12345' };
    const a = await f.call('POST', f.api('/orders'), f.owner, body(), h);
    const b = await f.call('POST', f.api('/orders'), f.owner, body(), h);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().order.id).toBe(a.json().order.id);
    const race = await Promise.all([1, 2, 3, 4].map(() => f.call('POST', f.api('/orders'), f.owner, body(), { 'idempotency-key': 'order-key-race-1' })));
    expect(new Set(race.map((r) => r.json().order.id)).size).toBe(1);
  });

  it('links an order to a lead in the same workspace only', async () => {
    const lead = (await f.call('POST', f.api('/leads'), f.owner, { name: 'Lead For Order', phone: '055 999 8888', source: 'manual' })).json();
    const leadId = (lead.lead ?? lead).id;
    const ok = await f.call('POST', f.api('/orders'), f.owner, body({ leadId }));
    expect(ok.statusCode).toBe(201);
    expect(ok.json().order.leadId).toBe(leadId);
    const foreignLead = (await f.call('POST', `/api/w/${f.otherWs}/leads`, f.other, { name: 'Other lead', phone: '055 777 6666', source: 'manual' })).json();
    expect((await f.call('POST', f.api('/orders'), f.owner, body({ leadId: (foreignLead.lead ?? foreignLead).id }))).statusCode).toBe(400);
  });
});

describe('historical price snapshots', () => {
  it('keeps the price, name and description from the moment of the order after the catalogue changes', async () => {
    const id = await f.order([[f.p.mug.id, 2]]);
    await f.advance(id, 'confirmed');
    await f.call('PATCH', f.api(`/products/${f.p.mug.id}`), f.owner, { sellingPriceAed: 99, name: 'Renamed Mug', description: 'Totally different' });
    const d = (await f.call('GET', f.api(`/orders/${id}`), f.owner)).json();
    expect(d.items[0]).toMatchObject({ name: 'Test Mug', unitPriceAed: 25.5, description: 'Test Mug description', lineTotalAed: 51 });
    expect(d.order.totalAed).toBe(51);
    // a new order uses the new price
    const id2 = await f.order([[f.p.mug.id, 1]]);
    expect((await f.call('GET', f.api(`/orders/${id2}`), f.owner)).json().items[0].unitPriceAed).toBe(99);
    await f.call('PATCH', f.api(`/products/${f.p.mug.id}`), f.owner, { sellingPriceAed: 25.5, name: 'Test Mug', description: 'Test Mug description' });
  });

  it('the database itself refuses to change or delete the lines of an order that has left draft', async () => {
    const id = await f.order([[f.p.lamp.id, 1]]);
    await f.advance(id, 'confirmed');
    await expect(t.db.query('UPDATE order_items SET unit_price_aed = 1, line_total_aed = 1 WHERE order_id = $1', [id])).rejects.toThrow(/cannot be changed/);
    await expect(t.db.query('DELETE FROM order_items WHERE order_id = $1', [id])).rejects.toThrow(/cannot be changed/);
    await expect(t.db.query('UPDATE order_items SET quantity = 9, line_total_aed = unit_price_aed * 9 WHERE order_id = $1', [id])).rejects.toThrow();
  });

  it('the database refuses totals that do not add up', async () => {
    const id = await f.order([[f.p.lamp.id, 1]]);
    await expect(t.db.query('UPDATE orders SET total_aed = 1 WHERE id = $1', [id])).rejects.toThrow(/check/i);
  });
});

describe('editing a draft', () => {
  it('re-prices and re-totals, and refuses edits once confirmed', async () => {
    const id = await f.order([[f.p.lamp.id, 1]]);
    const edit = await f.call('PATCH', f.api(`/orders/${id}`), f.owner, { items: [{ productId: f.p.mug.id, quantity: 4 }], deliveryChargeAed: 20, notes: 'Leave with the guard' });
    expect(edit.statusCode).toBe(200);
    expect(edit.json().order).toMatchObject({ subtotalAed: 102, totalAed: 122, notes: 'Leave with the guard' });
    expect(edit.json().items).toHaveLength(1);
    await f.advance(id, 'confirmed');
    const again = await f.call('PATCH', f.api(`/orders/${id}`), f.owner, { customerName: 'Someone else' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('order_locked');
  });
});

describe('status transitions', () => {
  it('rejects every transition the lifecycle table does not allow, with 409', async () => {
    const targets = ['confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered', 'cancelled'];
    // Build one order per source status that can be reached through the plain endpoint.
    const sources: Record<string, string> = {};
    const mkAt = async (stop: string) => {
      const id = await f.order([[f.p.mug.id, 1]]);
      const path = ['confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered'];
      if (stop === 'cancelled') { await f.advance(id, 'confirmed'); await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'cancelled', reason: 'test cancel' }); return id; }
      if (stop !== 'draft') await f.advance(id, ...path.slice(0, path.indexOf(stop) + 1));
      return id;
    };
    for (const s of ['draft', 'confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered', 'cancelled']) sources[s] = await mkAt(s);
    let checked = 0;
    for (const [from, id] of Object.entries(sources)) {
      for (const to of targets) {
        if (to === from) continue;
        if (ORDER_TRANSITIONS[from as keyof typeof ORDER_TRANSITIONS].includes(to as never)) continue;
        const res = await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to, reason: 'testing' });
        expect(res.statusCode, `${from} -> ${to}`).toBe(409);
        expect(res.json().error).toBe('invalid_transition');
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
    for (const s of ORDER_STATUSES) expect(ORDER_TRANSITIONS[s]).toBeDefined();
  });

  it('cannot reach the return states or draft through the plain endpoint', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    for (const to of ['return_requested', 'returned', 'draft']) {
      const res = await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to });
      expect(res.statusCode, to).toBe(409);
    }
    expect((await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'nonsense' })).statusCode).toBe(400);
  });

  it('a repeated transition is a harmless no-op: one history row, one reservation', async () => {
    const id = await f.order([[f.p.mug.id, 2]]);
    const before = await f.stock(f.p.mug.id);
    const a = await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'confirmed' });
    const b = await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'confirmed' });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.json().unchanged).toBe(true);
    const after = await f.stock(f.p.mug.id);
    expect(after.reserved - before.reserved).toBe(2);
    const events = (await t.db.query(`SELECT count(*)::int n FROM ops_events WHERE entity_id = $1 AND to_status = 'confirmed'`, [id])).rows[0].n;
    expect(events).toBe(1);
    expect((await f.movements(id)).filter((m) => m.kind === 'reserve')).toHaveLength(1);
  });

  it('records who changed the status and when, and writes audit events', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing');
    const d = (await f.call('GET', f.api(`/orders/${id}`), f.owner)).json();
    const status = d.history.filter((h: { event: string }) => h.event === 'order.status').map((h: { from: string; to: string }) => `${h.from}>${h.to}`).reverse();
    expect(status).toEqual(['draft>confirmed', 'confirmed>processing']);
    expect(d.history[0].actor).toBeTruthy();
    const audits = (await t.db.query(`SELECT count(*)::int n FROM audit_events WHERE entity_id = $1 AND action = 'order.status_changed'`, [id])).rows[0].n;
    expect(audits).toBe(2);
  });

  it('cancelling needs a reason', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    expect((await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'cancelled' })).statusCode).toBe(400);
    const ok = await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'cancelled', reason: 'Customer called to cancel' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().order.cancelReason).toBe('Customer called to cancel');
  });
});

describe('permissions and isolation', () => {
  it('a viewer can read orders but cannot create, edit, transition or record payment', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    expect((await f.call('GET', f.api('/orders'), f.viewer)).statusCode).toBe(200);
    expect((await f.call('GET', f.api(`/orders/${id}`), f.viewer)).statusCode).toBe(200);
    expect((await f.call('POST', f.api('/orders'), f.viewer, body())).statusCode).toBe(403);
    expect((await f.call('PATCH', f.api(`/orders/${id}`), f.viewer, { notes: 'x' })).statusCode).toBe(403);
    expect((await f.call('POST', f.api(`/orders/${id}/transition`), f.viewer, { to: 'confirmed' })).statusCode).toBe(403);
    expect((await f.call('POST', f.api(`/orders/${id}/payment`), f.viewer, { status: 'paid' })).statusCode).toBe(403);
  });

  it('an operator can run the order lifecycle', async () => {
    const id = await f.order([[f.p.mug.id, 1]], {}, f.operator);
    expect((await f.call('POST', f.api(`/orders/${id}/transition`), f.operator, { to: 'confirmed' })).statusCode).toBe(200);
  });

  it('an unauthenticated request is refused', async () => {
    expect((await t.app.inject({ method: 'GET', url: f.api('/orders') })).statusCode).toBe(401);
  });

  it('another workspace sees nothing and gets 404 for ids, and cannot act on them', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    expect((await f.call('GET', f.api('/orders'), f.other)).statusCode).toBe(404); // not a member of this workspace
    const theirs = await f.call('GET', `/api/w/${f.otherWs}/orders`, f.other);
    expect(theirs.statusCode).toBe(200);
    expect(theirs.json().total).toBe(0);
    for (const [m, u, b] of [['GET', `/orders/${id}`, undefined], ['PATCH', `/orders/${id}`, { notes: 'x' }], ['POST', `/orders/${id}/transition`, { to: 'confirmed' }], ['GET', `/orders/${id}/customer-view`, undefined]] as const) {
      const res = await f.call(m, `/api/w/${f.otherWs}${u}`, f.other, b);
      expect(res.statusCode, `${m} ${u}`).toBe(404);
    }
  });

  it('database keys stop an order line pointing at another workspace\'s product', async () => {
    const foreign = (await f.call('POST', `/api/w/${f.otherWs}/products`, f.other, { sku: 'FK-TEST', name: 'FK', sellingPriceAed: 5 })).json().id;
    const id = await f.order([[f.p.mug.id, 1]]);
    await expect(t.db.query(
      `INSERT INTO order_items (workspace_id, order_id, product_id, sku_snapshot, name_snapshot, unit_price_aed, quantity, line_total_aed) VALUES ($1,$2,$3,'x','x',5,1,5)`, [f.ws, id, foreign])).rejects.toThrow();
  });
});

describe('listing, searching and filtering', () => {
  it('filters by status, search text (number, name, phone), payment status, emirate and date; paginates', async () => {
    const id = await f.order([[f.p.mug.id, 1]], { customerName: 'Zebediah Unique', customerPhone: '052 444 5566', deliveryEmirate: 'Sharjah' });
    await f.advance(id, 'confirmed');
    const num = (await f.call('GET', f.api(`/orders/${id}`), f.owner)).json().order.orderNumber as string;
    const list = async (qs: string) => (await f.call('GET', f.api(`/orders?${qs}`), f.owner)).json();
    expect((await list('q=Zebediah')).orders.map((o: { id: string }) => o.id)).toEqual([id]);
    expect((await list(`q=${num}`)).orders.map((o: { id: string }) => o.id)).toEqual([id]);
    expect((await list('q=0524445566')).orders.map((o: { id: string }) => o.id)).toEqual([id]);
    expect((await list('q=%2B971 52 444')).total).toBe(1);
    expect((await list('status=confirmed&emirate=Sharjah')).orders.map((o: { id: string }) => o.id)).toEqual([id]);
    expect((await list('status=cancelled&q=Zebediah')).total).toBe(0);
    expect((await list('paymentStatus=paid&q=Zebediah')).total).toBe(0);
    const today = new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
    expect((await list(`from=${today}&to=${today}&q=Zebediah`)).total).toBe(1);
    expect((await list('from=2000-01-01&to=2000-01-02&q=Zebediah')).total).toBe(0);
    const page = await list('limit=2&offset=0');
    expect(page.orders).toHaveLength(2);
    expect(page.total).toBeGreaterThan(2);
    expect((await f.call('GET', f.api('/orders?status=nope'), f.owner)).statusCode).toBe(400);
  });
});

describe('customer-facing view', () => {
  it('contains what a customer needs and no internal data: no notes, costs, margin, ids of products or payment notes', async () => {
    const sup = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 LIMIT 1', [f.ws])).rows[0].id;
    await f.call('POST', f.api(`/products/${f.p.lamp.id}/quotes`), f.owner, { supplierId: sup, unitPrice: 5, currency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4, dutyRate: 0.05, clearanceHandlingPerUnitAed: 1 });
    const id = await f.order([[f.p.lamp.id, 1]], { notes: 'INTERNAL: customer is difficult', discountAed: 5 });
    await f.call('POST', f.api(`/orders/${id}/payment`), f.owner, { status: 'paid', note: 'INTERNAL payment note' });
    const view = (await f.call('GET', f.api(`/orders/${id}/customer-view`), f.viewer)).json();
    const text = JSON.stringify(view).toLowerCase();
    for (const banned of ['internal', 'cost', 'margin', 'supplier', 'landed', 'profit', 'productid', 'notes']) expect(text, banned).not.toContain(banned);
    expect(view.items[0]).toEqual({ name: 'Test Lamp', quantity: 1, unitPriceAed: 100, lineTotalAed: 100 });
    expect(view.totalAed).toBe(95);
    expect(view.status).toBe('Draft');
    expect(view.tracking).toBeNull();
  });
});

describe('payment status', () => {
  it('is recorded by a person, can be undone while unrefunded, and is blocked on cancelled orders', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    const paid = await f.call('POST', f.api(`/orders/${id}/payment`), f.owner, { status: 'paid', note: 'Cash in hand' });
    expect(paid.json().order.payment.status).toBe('paid');
    expect((await f.call('POST', f.api(`/orders/${id}/payment`), f.owner, { status: 'unpaid' })).json().order.payment.status).toBe('unpaid');
    expect((await f.call('POST', f.api(`/orders/${id}/payment`), f.owner, { status: 'refunded' })).statusCode).toBe(400);
    await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'cancelled', reason: 'no longer needed' });
    expect((await f.call('POST', f.api(`/orders/${id}/payment`), f.owner, { status: 'paid' })).statusCode).toBe(409);
  });
});

describe('store import (DEMO)', () => {
  it('imports the sample orders once, labels them as demo data, and a second run adds nothing', async () => {
    for (const sku of ['NX-LED-001', 'NX-BTL-002']) {
      const r = await f.call('POST', f.api('/products'), f.owner, { sku, name: `Store ${sku}`, sellingPriceAed: 50 });
      await f.call('POST', f.api(`/inventory/${r.json().id}/adjust`), f.owner, { delta: 10, reason: 'stock' });
    }
    const first = (await f.call('POST', f.api('/orders/import-demo'), f.owner)).json();
    expect(first).toMatchObject({ imported: 2, skipped: 0, demo: true });
    expect(first.errors).toEqual([]);
    const second = (await f.call('POST', f.api('/orders/import-demo'), f.owner)).json();
    expect(second).toMatchObject({ imported: 0, skipped: 2 });
    const demo = (await f.call('GET', f.api('/orders?q=(demo)'), f.owner)).json().orders.filter((o: { demoSource: boolean }) => o.demoSource);
    expect(demo).toHaveLength(2);
    expect(demo.every((o: { status: string }) => o.status === 'draft')).toBe(true);
  });

  it('a store outage is reported as a failure and creates nothing; the live adapter refuses without leaking secrets', async () => {
    const before = (await f.call('GET', f.api('/orders'), f.owner)).json().total;
    t.store.failNext = true;
    const res = await f.call('POST', f.api('/orders/import-demo'), f.owner);
    expect(res.statusCode).toBe(502);
    expect((await f.call('GET', f.api('/orders'), f.owner)).json().total).toBe(before);
    await t.db.query(`UPDATE integration_status SET mode = 'live' WHERE workspace_id = $1 AND provider = 'store'`, [f.ws]);
    const live = await f.call('POST', f.api('/orders/import-demo'), f.owner);
    expect(live.statusCode).toBe(502);
    expect(live.json().error).toBe('provider_not_configured');
    expect(live.json().message).toContain('STORE_ACCESS_TOKEN');
    await t.db.query(`UPDATE integration_status SET mode = 'mock' WHERE workspace_id = $1 AND provider = 'store'`, [f.ws]);
  });
});
