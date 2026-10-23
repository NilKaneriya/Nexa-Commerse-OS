import { OpsProviderRegistry } from '../adapters/opsProviders.js';
import type { Actor } from '../services/audit.js';
import { createComplaint, updateComplaint } from '../services/complaints.js';
import { adjustInventory, setReorderLevel } from '../services/inventory.js';
import { createOrder, recordException, simulateShipmentEvent, transitionOrder, setPaymentStatus, type OrderDeps } from '../services/orders.js';
import { approveReturn, processRefund, requestReturn } from '../services/returns.js';
import type { Db } from './pool.js';
import type { SeedResult } from './seed.js';

const OPENING_STOCK: { sku: string; onHand: number; reorder: number }[] = [
  { sku: 'NX-LED-001', onHand: 40, reorder: 10 },
  { sku: 'NX-BTL-002', onHand: 120, reorder: 20 },
  { sku: 'NX-MSG-003', onHand: 10, reorder: 10 },
  { sku: 'NX-ORG-004', onHand: 25, reorder: 5 },
  { sku: 'NX-CAM-005', onHand: 0, reorder: 5 },
];

/**
 * Makes an order look older than it is by moving every timestamp that belongs to it back in time. The demo orders are built
 * through the real services (so every rule, snapshot and stock movement is genuine) and then aged, so that the dashboard has
 * delayed shipments and waiting orders to show on day one.
 */
async function age(db: Db, ws: string, orderId: string, hours: number): Promise<void> {
  const iv = `${hours} hours`;
  await db.query(
    `UPDATE orders SET created_at = created_at - $3::interval, updated_at = updated_at - $3::interval, confirmed_at = confirmed_at - $3::interval,
       shipped_at = shipped_at - $3::interval, delivered_at = delivered_at - $3::interval, cancelled_at = cancelled_at - $3::interval WHERE workspace_id = $1 AND id = $2`, [ws, orderId, iv]);
  await db.query(
    `UPDATE shipments SET packed_at = packed_at - $3::interval, shipped_at = shipped_at - $3::interval, delivered_at = delivered_at - $3::interval, last_event_at = last_event_at - $3::interval,
       exception_at = exception_at - $3::interval, expected_delivery_date = (expected_delivery_date::timestamp - $3::interval)::date, updated_at = updated_at - $3::interval
     WHERE workspace_id = $1 AND order_id = $2`, [ws, orderId, iv]);
  await db.query(
    `UPDATE returns SET requested_at = requested_at - $3::interval, decided_at = decided_at - $3::interval, refund_at = refund_at - $3::interval WHERE workspace_id = $1 AND order_id = $2`, [ws, orderId, iv]);
  await db.query(
    `UPDATE ops_events SET created_at = created_at - $3::interval WHERE workspace_id = $1 AND (
       (entity_type = 'order' AND entity_id = $2) OR (entity_type = 'shipment' AND entity_id IN (SELECT id FROM shipments WHERE order_id = $2))
       OR (entity_type = 'return' AND entity_id IN (SELECT id FROM returns WHERE order_id = $2)))`, [ws, orderId, iv]);
  await db.query('UPDATE inventory_movements SET created_at = created_at - $3::interval WHERE workspace_id = $1 AND order_id = $2', [ws, orderId, iv]);
}

/**
 * Demo orders, stock, shipments, returns and complaints. Customer names carry "(demo)". Shipments were booked with the MOCK
 * carrier and the refund was accepted by the MOCK payment provider: nothing real exists. Idempotent.
 */
export async function seedOpsDemo(db: Db, seed: SeedResult): Promise<{ created: boolean }> {
  // Existing databases gain the payment integration row (demo mode) even when the demo orders already exist.
  for (const ws of [seed.workspaces.demo, seed.workspaces.other]) {
    await db.query(
      `INSERT INTO integration_status (workspace_id, provider, mode, status, details) VALUES ($1,'payment','mock','demo',$2) ON CONFLICT DO NOTHING`,
      [ws, JSON.stringify({ note: 'Simulated refunds. Needs a payment provider account.' })]);
  }

  const ws = seed.workspaces.demo;
  const existing = await db.query('SELECT 1 FROM orders WHERE workspace_id = $1 LIMIT 1', [ws]);
  if (existing.rows[0]) return { created: false };

  const owner = seed.users.owner.id;
  const actor: Actor = { type: 'user', userId: owner };
  const deps: OrderDeps = { db, providers: new OpsProviderRegistry() };
  const pid = new Map((await db.query<{ sku: string; id: string }>('SELECT sku, id FROM products WHERE workspace_id = $1', [ws])).rows.map((r) => [r.sku, r.id]));
  const P = (sku: string) => pid.get(sku)!;

  for (const s of OPENING_STOCK) {
    await setReorderLevel(db, ws, P(s.sku), s.reorder, actor);
    if (s.onHand > 0) await adjustInventory(db, ws, P(s.sku), { delta: s.onHand, reason: 'Opening stock (demo data)' }, actor);
  }

  const customers = [
    { name: 'Aisha Al Mansoori (demo)', phone: '+971 50 123 4001', address: 'Villa 7, Street 12, Al Barsha 1', emirate: 'Dubai' as const },
    { name: 'Omar Haddad (demo)', phone: '+971 55 123 4002', address: 'Apt 904, Marina Heights, Al Reem Island', emirate: 'Abu Dhabi' as const },
    { name: 'Fatima Noor (demo)', phone: '+971 52 123 4003', address: 'Building 5, Al Majaz 2', emirate: 'Sharjah' as const },
    { name: 'Yusuf Rahman (demo)', phone: '+971 56 123 4004', address: 'Flat 12, Al Nuaimia 3', emirate: 'Ajman' as const },
    { name: 'Layla Karim (demo)', phone: '+971 50 123 4005', address: 'Villa 22, Jumeirah Village Circle', emirate: 'Dubai' as const },
    { name: 'Hassan Ali (demo)', phone: '+971 54 123 4006', address: 'Tower C, Business Bay', emirate: 'Dubai' as const },
    { name: 'Mariam Saeed (demo)', phone: '+971 58 123 4007', address: 'House 3, Khalidiyah', emirate: 'Abu Dhabi' as const },
    { name: 'Khalid Ibrahim (demo)', phone: '+971 50 123 4008', address: 'Apt 33, Al Taawun', emirate: 'Sharjah' as const },
    { name: 'Noura Salem (demo)', phone: '+971 55 123 4009', address: 'Villa 9, Mirdif', emirate: 'Dubai' as const },
    { name: 'Tariq Aziz (demo)', phone: '+971 56 123 4010', address: 'Flat 8, Al Rolla', emirate: 'Sharjah' as const },
  ];
  const make = async (c: number, lines: [string, number][], opts: { discount?: number; delivery?: number; method?: 'cod' | 'card' } = {}) => {
    const cu = customers[c]!;
    const out = await createOrder(db, ws, {
      customerName: cu.name, customerPhone: cu.phone, deliveryAddress: cu.address, deliveryEmirate: cu.emirate,
      items: lines.map(([sku, quantity]) => ({ productId: P(sku), quantity })), discountAed: opts.discount ?? 0, deliveryChargeAed: opts.delivery ?? 15, paymentMethod: opts.method ?? 'cod',
    }, actor);
    return out.order.id;
  };
  const go = async (id: string, ...steps: Parameters<typeof transitionOrder>[3][]) => { for (const to of steps) await transitionOrder(deps, ws, id, to, undefined, actor); };
  const toShipped = (id: string) => go(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped');
  const toDelivered = async (id: string) => { await toShipped(id); await go(id, 'delivered'); };

  // 1. Delivered and paid, a long time ago (the complaint below is about this one).
  const delivered = await make(0, [['NX-LED-001', 1], ['NX-BTL-002', 2]], { discount: 10 });
  await toDelivered(delivered);
  await setPaymentStatus(db, ws, delivered, 'paid', 'Cash collected on delivery (recorded by hand)', actor);
  await age(db, ws, delivered, 24 * 10);

  // 2. Shipped and now late.
  const late = await make(1, [['NX-LED-001', 2]], { method: 'card' });
  await toShipped(late);
  await age(db, ws, late, 24 * 6);

  // 3. Shipped with a delivery exception.
  const exception = await make(2, [['NX-ORG-004', 1]]);
  await toShipped(exception);
  await simulateShipmentEvent(deps, ws, exception, 'out_for_delivery', actor);
  await recordException(db, ws, exception, { kind: 'customer_unavailable', note: 'Nobody answered at the address. Courier will retry tomorrow.' }, actor);
  await age(db, ws, exception, 24);

  // 4. Ready to ship, 5. processing, 6. confirmed and waiting for more than a day.
  const packed = await make(3, [['NX-BTL-002', 1]]);
  await go(packed, 'confirmed', 'processing', 'ready_to_ship');
  await age(db, ws, packed, 6);
  const processing = await make(4, [['NX-MSG-003', 1]]);
  await go(processing, 'confirmed', 'processing');
  await age(db, ws, processing, 4);
  const waiting = await make(5, [['NX-LED-001', 1]]);
  await go(waiting, 'confirmed');
  await age(db, ws, waiting, 30);

  // 7. Two drafts, 8. a cancelled order (its reserved stock was given back).
  await make(6, [['NX-BTL-002', 1], ['NX-ORG-004', 1]]);
  await make(7, [['NX-LED-001', 1]]);
  const cancelled = await make(8, [['NX-LED-001', 1]]);
  await go(cancelled, 'confirmed');
  await transitionOrder(deps, ws, cancelled, 'cancelled', 'Customer changed their mind before packing', actor);
  await age(db, ws, cancelled, 48);

  // 9. Delivered, with a return waiting for an admin's decision for more than a day.
  const returning = await make(9, [['NX-MSG-003', 1]], { method: 'card' });
  await toDelivered(returning);
  await setPaymentStatus(db, ws, returning, 'paid', 'Card payment recorded by hand', actor);
  await age(db, ws, returning, 72);
  const item = (await db.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1', [returning])).rows[0]!.id;
  await requestReturn(db, ws, returning, { kind: 'return', reasonCode: 'not_as_described', reasonText: 'Strength is weaker than the listing suggests', items: [{ orderItemId: item, quantity: 1 }] }, actor);
  await db.query(`UPDATE returns SET requested_at = now() - interval '30 hours' WHERE order_id = $1`, [returning]);

  // 10. A refund that went as far as "simulated": approved, then accepted by the MOCK payment provider.
  const refunded = await make(0, [['NX-BTL-002', 1]]);
  await toDelivered(refunded);
  await setPaymentStatus(db, ws, refunded, 'paid', 'Cash collected on delivery (recorded by hand)', actor);
  await age(db, ws, refunded, 24 * 4);
  const rItem = (await db.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1', [refunded])).rows[0]!.id;
  const ret = await requestReturn(db, ws, refunded, { kind: 'refund', reasonCode: 'damaged', reasonText: 'Dented on arrival', items: [{ orderItemId: rItem, quantity: 1 }] }, actor);
  await approveReturn(db, ws, ret.return.id, { restock: false, note: 'Photo received' }, 'owner', actor);
  await processRefund(deps, ws, ret.return.id, 'owner', actor);

  // Complaints: one unresolved for days, one recent, one resolved.
  const c1 = await createComplaint(db, ws, { subject: 'Delivery took much longer than promised', description: 'Promised in 2 days, arrived after 6.', category: 'delivery', severity: 'high', orderId: delivered }, actor);
  await db.query(`UPDATE complaints SET created_at = now() - interval '60 hours' WHERE id = $1`, [c1.complaint.id]);
  await createComplaint(db, ws, { subject: 'Wrong colour received', description: 'Ordered the black organiser, a white one was delivered.', category: 'product', severity: 'medium', orderId: exception }, actor);
  const c3 = await createComplaint(db, ws, { subject: 'Asked for an invoice copy', description: 'Customer needs a VAT invoice for the delivered order.', category: 'billing', severity: 'low', orderId: delivered }, actor);
  await updateComplaint(db, ws, c3.complaint.id, { status: 'resolved', resolution: 'Invoice emailed to the customer.' }, 'owner', actor);
  await db.query(`UPDATE complaints SET created_at = now() - interval '5 days', resolved_at = now() - interval '4 days' WHERE id = $1`, [c3.complaint.id]);

  return { created: true };
}
