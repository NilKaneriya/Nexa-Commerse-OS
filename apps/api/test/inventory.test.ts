import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { availableStock, releaseStock, reserveStock, shipStock } from '../src/services/inventory.js';
import { withTx } from '../src/db/pool.js';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupOps, type OpsFixtures } from './opsFixtures.js';

let t: TestCtx;
let f: OpsFixtures;

beforeAll(async () => { t = await createTestCtx(); f = await setupOps(t); });
afterAll(() => t.close());

const transition = (id: string, to: string, reason?: string, token = f.owner) => f.call('POST', f.api(`/orders/${id}/transition`), token, { to, reason });
const newProduct = async (sku: string, onHand: number | null) => {
  const id = (await f.call('POST', f.api('/products'), f.owner, { sku, name: sku, sellingPriceAed: 10 })).json().id as string;
  if (onHand) await f.call('POST', f.api(`/inventory/${id}/adjust`), f.owner, { delta: onHand, reason: 'test stock' });
  return id;
};
const check = async (id: string) => {
  const s = await f.stock(id);
  expect(s.on_hand).toBeGreaterThanOrEqual(0);
  expect(s.reserved).toBeGreaterThanOrEqual(0);
  expect(s.reserved).toBeLessThanOrEqual(s.on_hand);
  return s;
};

describe('reservation and release', () => {
  it('confirming reserves exactly the ordered units and logs a movement per line', async () => {
    const before = await f.stock(f.p.lamp.id);
    const id = await f.order([[f.p.lamp.id, 3], [f.p.mug.id, 2]]);
    expect((await f.stock(f.p.lamp.id)).reserved).toBe(before.reserved); // a draft holds nothing
    expect((await transition(id, 'confirmed')).statusCode).toBe(200);
    const after = await f.stock(f.p.lamp.id);
    expect(after).toEqual({ on_hand: before.on_hand, reserved: before.reserved + 3 });
    expect((await f.movements(id)).map((m) => `${m.kind}:${m.quantity}`).sort()).toEqual(['reserve:2', 'reserve:3']);
  });

  it('an order that cannot be fully covered reserves nothing at all and says what is short', async () => {
    const lampBefore = await f.stock(f.p.lamp.id);
    const scarceBefore = await f.stock(f.p.scarce.id);
    const id = await f.order([[f.p.lamp.id, 1], [f.p.scarce.id, scarceBefore.on_hand + 1]]);
    const res = await transition(id, 'confirmed');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('insufficient_stock');
    expect(res.json().details).toMatchObject({ productId: f.p.scarce.id, requested: scarceBefore.on_hand + 1, available: scarceBefore.on_hand - scarceBefore.reserved });
    expect(await f.stock(f.p.lamp.id)).toEqual(lampBefore);
    expect(await f.stock(f.p.scarce.id)).toEqual(scarceBefore);
    expect(await f.movements(id)).toEqual([]);
    expect((await f.call('GET', f.api(`/orders/${id}`), f.owner)).json().order.status).toBe('draft');
  });

  it('a product with no inventory record cannot be reserved (nothing is on hand)', async () => {
    const p = await newProduct('NO-STOCK-REC', null);
    const id = await f.order([[p, 1]]);
    expect((await transition(id, 'confirmed')).json().error).toBe('insufficient_stock');
  });

  it('cancelling releases the reservation exactly once, from every reserved status', async () => {
    for (const path of [['confirmed'], ['confirmed', 'processing'], ['confirmed', 'processing', 'ready_to_ship']]) {
      const before = await f.stock(f.p.mug.id);
      const id = await f.order([[f.p.mug.id, 4]]);
      await f.advance(id, ...path);
      expect((await f.stock(f.p.mug.id)).reserved).toBe(before.reserved + 4);
      const res = await transition(id, 'cancelled', 'Customer cancelled');
      expect(res.statusCode).toBe(200);
      expect(await f.stock(f.p.mug.id)).toEqual(before);
      const again = await transition(id, 'cancelled', 'Customer cancelled');
      expect(again.json().unchanged).toBe(true);
      expect(await f.stock(f.p.mug.id)).toEqual(before);
      expect((await f.movements(id)).filter((m) => m.kind === 'release')).toHaveLength(1);
    }
  });

  it('cancelling a draft touches no stock', async () => {
    const before = await f.stock(f.p.mug.id);
    const id = await f.order([[f.p.mug.id, 4]]);
    expect((await transition(id, 'cancelled', 'Never mind')).statusCode).toBe(200);
    expect(await f.stock(f.p.mug.id)).toEqual(before);
    expect(await f.movements(id)).toEqual([]);
  });

  it('shipping takes the units out of stock (on hand and reserved) once; a shipped order cannot be cancelled', async () => {
    const before = await f.stock(f.p.lamp.id);
    const id = await f.order([[f.p.lamp.id, 5]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
    expect(await f.stock(f.p.lamp.id)).toEqual({ on_hand: before.on_hand - 5, reserved: before.reserved });
    expect((await transition(id, 'shipped')).json().unchanged).toBe(true);
    expect(await f.stock(f.p.lamp.id)).toEqual({ on_hand: before.on_hand - 5, reserved: before.reserved });
    const cancel = await transition(id, 'cancelled', 'Too late');
    expect(cancel.statusCode).toBe(409);
    expect((await f.movements(id)).filter((m) => m.kind === 'ship')).toHaveLength(1);
  });

  it('the stock functions are idempotent per order line, even when called directly twice', async () => {
    const id = await f.order([[f.p.mug.id, 2]]);
    const { rows } = await t.db.query('SELECT id, product_id, quantity FROM order_items WHERE order_id = $1', [id]);
    const lines = rows.map((r) => ({ orderItemId: r.id, productId: r.product_id, quantity: r.quantity }));
    const before = await f.stock(f.p.mug.id);
    const actor = { type: 'system' as const };
    await withTx(t.db, async (c) => { await reserveStock(c, f.ws, id, lines, actor); await reserveStock(c, f.ws, id, lines, actor); });
    expect((await f.stock(f.p.mug.id)).reserved).toBe(before.reserved + 2);
    await withTx(t.db, async (c) => { await shipStock(c, f.ws, id, lines, actor); await shipStock(c, f.ws, id, lines, actor); });
    expect(await f.stock(f.p.mug.id)).toEqual({ on_hand: before.on_hand - 2, reserved: before.reserved });
    // nothing is left to release once shipped
    await withTx(t.db, async (c) => { expect(await releaseStock(c, f.ws, id, lines, actor, 'x')).toBe(0); });
    expect(await f.stock(f.p.mug.id)).toEqual({ on_hand: before.on_hand - 2, reserved: before.reserved });
  });
});

describe('concurrent orders', () => {
  it('never oversell: with 3 units and 8 simultaneous single-unit orders exactly 3 succeed', async () => {
    const p = await newProduct('RACE-3', 3);
    const ids = await Promise.all(Array.from({ length: 8 }, () => f.order([[p, 1]])));
    const results = await Promise.all(ids.map((id) => transition(id, 'confirmed')));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(3);
    const failed = results.filter((r) => r.statusCode !== 200);
    expect(failed).toHaveLength(5);
    expect(new Set(failed.map((r) => r.json().error))).toEqual(new Set(['insufficient_stock']));
    expect(await check(p)).toEqual({ on_hand: 3, reserved: 3 });
  });

  it('never oversell with different quantities: 10 units, orders of 4, 4, 4, 3 -> the reserved total never exceeds 10', async () => {
    const p = await newProduct('RACE-10', 10);
    const ids = await Promise.all([4, 4, 4, 3].map((q) => f.order([[p, q]])));
    const results = await Promise.all(ids.map((id) => transition(id, 'confirmed')));
    const ok = results.filter((r) => r.statusCode === 200).length;
    const s = await check(p);
    expect(s.reserved).toBeLessThanOrEqual(10);
    expect(ok).toBeGreaterThanOrEqual(2);
    expect(ok).toBeLessThanOrEqual(3);
  });

  it('the same order confirmed twice at once reserves once', async () => {
    const p = await newProduct('RACE-SAME', 5);
    const id = await f.order([[p, 2]]);
    const [a, b] = await Promise.all([transition(id, 'confirmed'), transition(id, 'confirmed')]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(await check(p)).toEqual({ on_hand: 5, reserved: 2 });
    expect((await f.movements(id)).filter((m) => m.kind === 'reserve')).toHaveLength(1);
  });

  it('multi-line orders that list products in opposite orders do not deadlock', async () => {
    const a = await newProduct('DL-A', 100);
    const b = await newProduct('DL-B', 100);
    const ids = await Promise.all(Array.from({ length: 12 }, (_, i) => f.order(i % 2 ? [[a, 1], [b, 1]] : [[b, 1], [a, 1]])));
    const results = await Promise.all(ids.map((id) => transition(id, 'confirmed')));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(await check(a)).toEqual({ on_hand: 100, reserved: 12 });
    expect(await check(b)).toEqual({ on_hand: 100, reserved: 12 });
  });

  it('cancelling and confirming at the same moment leaves consistent stock', async () => {
    const p = await newProduct('RACE-CANCEL', 5);
    const id = await f.order([[p, 2]]);
    await Promise.all([transition(id, 'confirmed'), transition(id, 'cancelled', 'race test')]);
    const s = await check(p);
    const status = (await f.call('GET', f.api(`/orders/${id}`), f.owner)).json().order.status;
    expect(s.reserved).toBe(status === 'confirmed' ? 2 : 0);
  });
});

describe('manual stock changes', () => {
  it('receives, removes and counts stock, logging each change with who and why', async () => {
    const p = await newProduct('ADJ-1', 10);
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 5, reason: 'Delivery from supplier' })).json()).toMatchObject({ onHand: 15, available: 15 });
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: -3, reason: 'Damaged in storage' })).json().onHand).toBe(12);
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { setOnHand: 20, reason: 'Stock count' })).json().onHand).toBe(20);
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { setOnHand: 20, reason: 'Counted again' })).json().unchanged).toBe(true);
    const { movements } = (await f.call('GET', f.api(`/inventory/${p}/movements`), f.owner)).json();
    expect(movements.map((m: { kind: string; quantity: number }) => `${m.kind}:${m.quantity}`)).toEqual(['count:8', 'adjust:-3', 'receive:5', 'receive:10']);
    expect(movements[0].reason).toBe('Stock count');
    expect(movements[0].actor).toBeTruthy();
  });

  it('refuses to go below zero or below what open orders have reserved', async () => {
    const p = await newProduct('ADJ-2', 10);
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: -11, reason: 'Too many' })).statusCode).toBe(400);
    const id = await f.order([[p, 6]]);
    await f.advance(id, 'confirmed');
    const res = await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { setOnHand: 5, reason: 'Count says five' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('below_reserved');
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: -4, reason: 'Remove four' })).json().onHand).toBe(6);
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: -1, reason: 'Remove one more' })).statusCode).toBe(409);
    expect(await check(p)).toEqual({ on_hand: 6, reserved: 6 });
  });

  it('validates the request, enforces roles and workspace isolation', async () => {
    const p = await newProduct('ADJ-3', 10);
    for (const b of [{ reason: 'no change' }, { delta: 1, setOnHand: 1, reason: 'both' }, { delta: 1 }, { delta: 1.5, reason: 'fraction' }]) {
      expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, b)).statusCode).toBe(400);
    }
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.viewer, { delta: 1, reason: 'viewer try' })).statusCode).toBe(403);
    expect((await f.call('POST', f.api(`/inventory/${p}/adjust`), f.operator, { delta: 1, reason: 'operator ok' })).statusCode).toBe(200);
    expect((await f.call('POST', `/api/w/${f.otherWs}/inventory/${p}/adjust`, f.other, { delta: 1, reason: 'cross workspace' })).statusCode).toBe(404);
    expect((await f.call('GET', `/api/w/${f.otherWs}/inventory/${p}/movements`, f.other)).statusCode).toBe(404);
    const theirs = (await f.call('GET', `/api/w/${f.otherWs}/inventory`, f.other)).json().items.map((i: { productId: string }) => i.productId);
    expect(theirs).not.toContain(p);
  });

  it('lists inventory with on hand, reserved, available and low-stock flags; filters and searches', async () => {
    const p = await newProduct('LIST-LOW', 4);
    await f.call('PATCH', f.api(`/inventory/${p}/reorder-level`), f.owner, { reorderLevel: 6 });
    const all = (await f.call('GET', f.api('/inventory'), f.owner)).json().items;
    const row = all.find((i: { productId: string }) => i.productId === p);
    expect(row).toMatchObject({ onHand: 4, reserved: 0, available: 4, reorderLevel: 6, lowStock: true, outOfStock: false, tracked: true });
    const low = (await f.call('GET', f.api('/inventory?lowOnly=true'), f.owner)).json().items;
    expect(low.every((i: { lowStock: boolean }) => i.lowStock)).toBe(true);
    expect(low.some((i: { productId: string }) => i.productId === p)).toBe(true);
    expect((await f.call('GET', f.api('/inventory?q=LIST-LOW'), f.owner)).json().items).toHaveLength(1);
  });
});

describe('database-level guarantees', () => {
  it('refuses negative stock, reserved above on hand, and a second movement for the same line and kind', async () => {
    const p = await newProduct('DB-1', 5);
    await expect(t.db.query('UPDATE inventory_items SET on_hand = -1 WHERE product_id = $1', [p])).rejects.toThrow();
    await expect(t.db.query('UPDATE inventory_items SET reserved = 6 WHERE product_id = $1', [p])).rejects.toThrow();
    await expect(t.db.query('UPDATE inventory_items SET reserved = -1 WHERE product_id = $1', [p])).rejects.toThrow();
    const id = await f.order([[p, 1]]);
    await f.advance(id, 'confirmed');
    const m = (await t.db.query(`SELECT workspace_id, product_id, ref_id FROM inventory_movements WHERE order_id = $1`, [id])).rows[0];
    await expect(t.db.query(
      `INSERT INTO inventory_movements (workspace_id, product_id, kind, quantity, on_hand_after, reserved_after, ref_id, actor_type) VALUES ($1,$2,'reserve',1,5,2,$3,'system')`,
      [m.workspace_id, m.product_id, m.ref_id])).rejects.toThrow(/unique|duplicate/i);
  });
});

describe('low-stock flag and the marketing planner', () => {
  it('availableStock is null without a record and real numbers with one', async () => {
    const none = await newProduct('AV-NONE', null);
    const some = await newProduct('AV-SOME', 7);
    expect(await availableStock(t.db, f.ws, none)).toBeNull();
    expect(await availableStock(t.db, f.ws, some)).toBe(7);
    const id = await f.order([[some, 2]]);
    await f.advance(id, 'confirmed');
    expect(await availableStock(t.db, f.ws, some)).toBe(5);
  });

  it('the campaign planner now sees real stock: zero stock is a high risk', async () => {
    const empty = await newProduct('PLAN-EMPTY', null);
    await f.call('POST', f.api(`/inventory/${empty}/adjust`), f.owner, { delta: 1, reason: 'one unit' });
    await f.call('POST', f.api(`/inventory/${empty}/adjust`), f.owner, { delta: -1, reason: 'sold in store' });
    const plan = await f.call('POST', f.api('/marketing/plan'), f.owner, { productId: empty });
    expect(plan.statusCode).toBe(200);
    expect(JSON.stringify(plan.json())).toContain('out_of_stock');
  });

  it('a shortage is announced once, and the flag resets when stock recovers', async () => {
    const p = await newProduct('FLAG-1', 3);
    await f.call('PATCH', f.api(`/inventory/${p}/reorder-level`), f.owner, { reorderLevel: 5 });
    await t.db.query(`UPDATE inventory_items SET low_stock_alerted_at = now() WHERE product_id = $1`, [p]);
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 1, reason: 'still low' });
    expect((await t.db.query('SELECT low_stock_alerted_at FROM inventory_items WHERE product_id = $1', [p])).rows[0].low_stock_alerted_at).not.toBeNull();
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 10, reason: 'restocked' });
    expect((await t.db.query('SELECT low_stock_alerted_at FROM inventory_items WHERE product_id = $1', [p])).rows[0].low_stock_alerted_at).toBeNull();
  });
});
