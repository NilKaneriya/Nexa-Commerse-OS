import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveCarrier, LivePayment, LiveStore, ProviderError } from '../src/adapters/opsProviders.js';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupOps, type OpsFixtures } from './opsFixtures.js';

let t: TestCtx;
let f: OpsFixtures;

beforeAll(async () => { t = await createTestCtx(); f = await setupOps(t); });
afterAll(() => t.close());

const transition = (id: string, to: string, token = f.owner) => f.call('POST', f.api(`/orders/${id}/transition`), token, { to, reason: 'test' });
const detail = async (id: string) => (await f.call('GET', f.api(`/orders/${id}`), f.owner)).json();
const dubaiToday = (offsetDays = 0) => new Date(Date.now() + 4 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe('packing and shipping with the mock carrier', () => {
  it('packing creates one shipment; shipping books it once and records tracking, an expected date and the simulated label', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship');
    let d = await detail(id);
    expect(d.shipment).toMatchObject({ status: 'packed', trackingNumber: null });
    expect(d.shipment.packedAt).toBeTruthy();
    const calls = t.carrier.calls.length;
    expect((await transition(id, 'shipped')).statusCode).toBe(200);
    d = await detail(id);
    expect(t.carrier.calls.length).toBe(calls + 1);
    expect(d.shipment).toMatchObject({ status: 'in_transit', simulated: true, carrier: 'mock', expectedDeliveryDate: dubaiToday(3) });
    expect(d.shipment.trackingNumber).toMatch(/^MOCK-/);
    const note = (await t.db.query(`SELECT note FROM ops_events WHERE event = 'shipment.shipped' AND entity_id = $1`, [d.shipment.id])).rows[0].note as string;
    expect(note).toContain('MOCK carrier');
    // a repeat does not call the carrier again
    expect((await transition(id, 'shipped')).json().unchanged).toBe(true);
    expect(t.carrier.calls.length).toBe(calls + 1);
    expect((await t.db.query('SELECT count(*)::int n FROM shipments WHERE order_id = $1', [id])).rows[0].n).toBe(1);
  });

  it('two simultaneous ship requests book one shipment and deduct stock once', async () => {
    const id = await f.order([[f.p.lamp.id, 2]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship');
    const before = await f.stock(f.p.lamp.id);
    const calls = t.carrier.calls.length;
    const [a, b] = await Promise.all([transition(id, 'shipped'), transition(id, 'shipped')]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(t.carrier.calls.length).toBe(calls + 1);
    expect(await f.stock(f.p.lamp.id)).toEqual({ on_hand: before.on_hand - 2, reserved: before.reserved - 2 });
  });

  it('a carrier outage leaves everything exactly as it was, is audited, and a retry then succeeds', async () => {
    const id = await f.order([[f.p.lamp.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship');
    const before = await f.stock(f.p.lamp.id);
    t.carrier.failNext = true;
    const res = await transition(id, 'shipped');
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('provider_unavailable');
    const d = await detail(id);
    expect(d.order.status).toBe('ready_to_ship');
    expect(d.shipment).toMatchObject({ status: 'packed', trackingNumber: null });
    expect(await f.stock(f.p.lamp.id)).toEqual(before);
    expect((await f.movements(id)).some((m) => m.kind === 'ship')).toBe(false);
    expect((await t.db.query(`SELECT count(*)::int n FROM audit_events WHERE entity_id = $1 AND action = 'shipment.booking_failed'`, [id])).rows[0].n).toBe(1);
    const retry = await transition(id, 'shipped');
    expect(retry.statusCode).toBe(200);
    expect((await detail(id)).shipment.status).toBe('in_transit');
    expect((await f.stock(f.p.lamp.id)).on_hand).toBe(before.on_hand - 1);
  });

  it('when the workspace shipping integration is live, the refusing adapter blocks shipping and names the missing credentials', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship');
    await t.db.query(`UPDATE integration_status SET mode = 'live' WHERE workspace_id = $1 AND provider = 'shipping'`, [f.ws]);
    const calls = t.carrier.calls.length;
    const res = await transition(id, 'shipped');
    await t.db.query(`UPDATE integration_status SET mode = 'mock' WHERE workspace_id = $1 AND provider = 'shipping'`, [f.ws]);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('provider_not_configured');
    expect(res.json().message).toContain('CARRIER_API_KEY');
    expect(t.carrier.calls.length).toBe(calls); // the mock was not used as a fallback
    expect((await detail(id)).order.status).toBe('ready_to_ship');
  });

  it('live adapters never succeed, even with credentials, and never reveal them', async () => {
    const creds = { carrierApiKey: 'sk_live_SECRETVALUE', carrierAccount: 'ACCT-SECRET', paymentSecretKey: 'pay_SECRETVALUE', storeUrl: 'https://shop.example', storeAccessToken: 'shpat_SECRETVALUE' };
    const calls = [
      () => new LiveCarrier(creds).bookShipment({ orderId: 'o', orderNumber: 'n', recipientName: 'r', recipientPhone: 'p', address: 'a', emirate: 'Dubai', parcels: [], codAmountAed: null, idempotencyKey: 'k' }),
      () => new LivePayment(creds).refund({ returnId: 'r', orderNumber: 'n', amountAed: 1, idempotencyKey: 'k' }),
      () => new LiveStore(creds).fetchNewOrders(),
    ];
    for (const c of calls) {
      const err = await c().then(() => null, (e) => e as ProviderError);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err!.code).toBe('not_enabled');
      expect(err!.message).not.toMatch(/SECRET/);
    }
    expect(JSON.stringify(new LiveCarrier(creds))).not.toMatch(/SECRET/);
    expect(JSON.stringify(new LivePayment(creds))).not.toMatch(/SECRET/);
    const missing = await new LiveCarrier(null).bookShipment({} as never).then(() => null, (e) => e as ProviderError);
    expect(missing!.code).toBe('not_configured');
    expect(missing!.message).toContain('CARRIER_ACCOUNT');
  });
});

describe('delivery, simulated events and exceptions', () => {
  it('simulated carrier events move the shipment, and "delivered" delivers the order', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
    const ofd = await f.call('POST', f.api(`/orders/${id}/shipment/simulate`), f.owner, { event: 'out_for_delivery' });
    expect(ofd.json().shipment.status).toBe('out_for_delivery');
    const del = await f.call('POST', f.api(`/orders/${id}/shipment/simulate`), f.owner, { event: 'delivered' });
    expect(del.statusCode).toBe(200);
    expect(del.json().order.status).toBe('delivered');
    expect(del.json().shipment).toMatchObject({ status: 'delivered' });
    expect(del.json().shipment.deliveredAt).toBeTruthy();
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/simulate`), f.owner, { event: 'out_for_delivery' })).statusCode).toBe(409);
  });

  it('simulated events are refused before shipping, for viewers, and across workspaces', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship');
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/simulate`), f.owner, { event: 'out_for_delivery' })).statusCode).toBe(409);
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/simulate`), f.viewer, { event: 'delivered' })).statusCode).toBe(403);
    expect((await f.call('POST', `/api/w/${f.otherWs}/orders/${id}/shipment/simulate`, f.other, { event: 'delivered' })).statusCode).toBe(404);
  });

  it('an open exception blocks delivery until it is resolved; each step is recorded', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
    const exc = await f.call('POST', f.api(`/orders/${id}/shipment/exception`), f.operator, { kind: 'address_issue', note: 'Building not found' });
    expect(exc.statusCode).toBe(200);
    expect(exc.json().shipment).toMatchObject({ status: 'exception', exception: { kind: 'address_issue', note: 'Building not found' } });
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/exception`), f.owner, { kind: 'delayed', note: 'Another one' })).statusCode).toBe(409);
    expect((await transition(id, 'delivered')).json().error).toBe('open_exception');
    const resolved = await f.call('POST', f.api(`/orders/${id}/shipment/exception/resolve`), f.owner, { note: 'Customer sent a pin', expectedDeliveryDate: dubaiToday(2) });
    expect(resolved.json().shipment).toMatchObject({ status: 'in_transit', exception: null, expectedDeliveryDate: dubaiToday(2) });
    expect(resolved.json().shipment.lastException.resolvedAt).toBeTruthy();
    expect((await transition(id, 'delivered')).statusCode).toBe(200);
    const shipEvents = (await t.db.query(`SELECT event FROM ops_events WHERE entity_type = 'shipment' AND entity_id = (SELECT id FROM shipments WHERE order_id = $1) ORDER BY id`, [id])).rows.map((r) => r.event);
    expect(shipEvents).toEqual(['shipment.packed', 'shipment.shipped', 'shipment.exception', 'shipment.exception_resolved', 'shipment.delivered']);
  });

  it('exceptions need a shipment that is on its way and a kind from the list; resolving needs an exception', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship');
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/exception`), f.owner, { kind: 'lost', note: 'not shipped yet' })).statusCode).toBe(409);
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/exception/resolve`), f.owner, { note: 'nothing to resolve' })).statusCode).toBe(409);
    await transition(id, 'shipped');
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/exception`), f.owner, { kind: 'bogus', note: 'bad kind' })).statusCode).toBe(400);
    expect((await f.call('POST', f.api(`/orders/${id}/shipment/exception`), f.viewer, { kind: 'lost', note: 'viewer try' })).statusCode).toBe(403);
    const noShipment = await f.order([[f.p.mug.id, 1]]);
    expect((await f.call('POST', f.api(`/orders/${noShipment}/shipment/exception`), f.owner, { kind: 'lost', note: 'no shipment' })).statusCode).toBe(404);
  });
});

describe('fulfilment queue and delay detection', () => {
  it('groups orders by what needs doing and flags delayed shipments', async () => {
    const a = await f.order([[f.p.mug.id, 1]]); await f.advance(a, 'confirmed');
    const b = await f.order([[f.p.mug.id, 1]]); await f.advance(b, 'confirmed', 'processing');
    const c = await f.order([[f.p.mug.id, 1]]); await f.advance(c, 'confirmed', 'processing', 'ready_to_ship');
    const d = await f.order([[f.p.mug.id, 1]]); await f.advance(d, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
    const e = await f.order([[f.p.mug.id, 1]]); await f.advance(e, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
    await t.db.query(`UPDATE shipments SET expected_delivery_date = $2::date WHERE order_id = $1`, [e, dubaiToday(-1)]);
    const q = (await f.call('GET', f.api('/fulfilment'), f.owner)).json();
    const ids = (list: { id: string }[]) => list.map((o) => o.id);
    expect(ids(q.toProcess)).toContain(a);
    expect(ids(q.processing)).toContain(b);
    expect(ids(q.readyToShip)).toContain(c);
    expect(ids(q.inTransit)).toEqual(expect.arrayContaining([d, e]));
    expect(q.inTransit.find((o: { id: string }) => o.id === e).delayed).toBe(true);
    expect(q.inTransit.find((o: { id: string }) => o.id === d).delayed).toBe(false);
    expect(q.delayedCount).toBeGreaterThanOrEqual(1);
    expect((await f.call('GET', `/api/w/${f.otherWs}/fulfilment`, f.other)).json().inTransit).toEqual([]);
  });

  it('a shipment in transit for more than three days counts as delayed even without an expected date', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
    await t.db.query(`UPDATE shipments SET expected_delivery_date = NULL, shipped_at = now() - interval '4 days' WHERE order_id = $1`, [id]);
    const q = (await f.call('GET', f.api('/fulfilment'), f.owner)).json();
    expect(q.inTransit.find((o: { id: string }) => o.id === id).delayed).toBe(true);
  });
});

describe('customer view of tracking', () => {
  it('shows the carrier, tracking number and expected date, labelled as simulated', async () => {
    const id = await f.order([[f.p.mug.id, 1]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
    const v = (await f.call('GET', f.api(`/orders/${id}/customer-view`), f.viewer)).json();
    expect(v.tracking).toMatchObject({ carrier: 'mock', status: 'in_transit', simulated: true });
    expect(v.tracking.trackingNumber).toMatch(/^MOCK-/);
    expect(v.status).toBe('Shipped');
  });
});
