import {
  DIRECT_TRANSITION_TARGETS, ORDER_STATUS_LABEL, ORDER_TRANSITIONS, OrderCalcError, RESERVED_STATUSES, computeOrderTotals,
  type OrderInput, type OrderStatus, type orderPatch,
} from '@nexa/shared';
import type { z } from 'zod';
import type pg from 'pg';
import { ProviderError, type ImportedOrder, type OpsProviderRegistry } from '../adapters/opsProviders.js';
import { withTx, type Db } from '../db/pool.js';
import { HttpError, badRequest, conflict, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { releaseStock, reserveStock, shipStock, type StockLine } from './inventory.js';
import { norms } from './leads.js';
import { logEvent, opsHistory } from './opsEvents.js';
import { dubaiDate } from './workflows.js';

type Tx = pg.PoolClient;
export interface OrderDeps { db: Db; providers: OpsProviderRegistry }

const addDays = (date: string, n: number): string => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

export const providerFailure = (e: unknown): HttpError =>
  e instanceof ProviderError ? new HttpError(502, e.message, `provider_${e.code}`) : new HttpError(502, 'The provider could not complete the request', 'provider_unavailable');

export async function integrationMode(db: Db | Tx, ws: string, provider: string): Promise<string> {
  const { rows } = await db.query<{ mode: string }>('SELECT mode FROM integration_status WHERE workspace_id = $1 AND provider = $2', [ws, provider]);
  return rows[0]?.mode ?? 'mock';
}

// ---- rows and mappers -----------------------------------------------------------------------------------------------------------

export interface OrderRow {
  id: string; order_number: string; status: OrderStatus; source: string; external_id: string | null;
  customer_name: string; customer_phone: string; customer_email: string | null; delivery_address: string; delivery_emirate: string; lead_id: string | null;
  subtotal_aed: number; discount_aed: number; delivery_charge_aed: number; total_aed: number;
  payment_method: string; payment_status: string; payment_note: string | null; notes: string | null; cancel_reason: string | null;
  created_at: string; updated_at: string; confirmed_at: string | null; shipped_at: string | null; delivered_at: string | null; cancelled_at: string | null;
}

const mapOrder = (r: OrderRow) => ({
  id: r.id, orderNumber: r.order_number, status: r.status, statusLabel: ORDER_STATUS_LABEL[r.status], source: r.source, externalId: r.external_id,
  demoSource: r.source === 'store_demo',
  customer: { name: r.customer_name, phone: r.customer_phone, email: r.customer_email },
  delivery: { address: r.delivery_address, emirate: r.delivery_emirate },
  leadId: r.lead_id,
  subtotalAed: r.subtotal_aed, discountAed: r.discount_aed, deliveryChargeAed: r.delivery_charge_aed, totalAed: r.total_aed,
  payment: { method: r.payment_method, status: r.payment_status, note: r.payment_note },
  notes: r.notes, cancelReason: r.cancel_reason,
  createdAt: r.created_at, updatedAt: r.updated_at, confirmedAt: r.confirmed_at, shippedAt: r.shipped_at, deliveredAt: r.delivered_at, cancelledAt: r.cancelled_at,
  allowedTransitions: ORDER_TRANSITIONS[r.status].filter((t) => DIRECT_TRANSITION_TARGETS.includes(t)),
});

interface ItemRow { id: string; product_id: string; sku_snapshot: string; name_snapshot: string; description_snapshot: string | null; unit_price_aed: number; quantity: number; line_total_aed: number }
const mapItem = (r: ItemRow) => ({
  id: r.id, productId: r.product_id, sku: r.sku_snapshot, name: r.name_snapshot, description: r.description_snapshot,
  unitPriceAed: r.unit_price_aed, quantity: r.quantity, lineTotalAed: r.line_total_aed,
});

export interface ShipmentRow {
  id: string; order_id: string; carrier: string; tracking_number: string | null; carrier_ref: string | null; status: string; delivery_mode: string;
  packed_at: string | null; shipped_at: string | null; delivered_at: string | null; expected_delivery_date: string | null;
  exception_kind: string | null; exception_note: string | null; exception_at: string | null; exception_resolved_at: string | null; last_event_at: string;
}
export const mapShipment = (r: ShipmentRow) => ({
  id: r.id, orderId: r.order_id, carrier: r.carrier, trackingNumber: r.tracking_number, status: r.status, simulated: r.delivery_mode === 'simulated',
  packedAt: r.packed_at, shippedAt: r.shipped_at, deliveredAt: r.delivered_at, expectedDeliveryDate: r.expected_delivery_date,
  exception: r.exception_kind && !r.exception_resolved_at ? { kind: r.exception_kind, note: r.exception_note, at: r.exception_at } : null,
  lastException: r.exception_kind ? { kind: r.exception_kind, note: r.exception_note, at: r.exception_at, resolvedAt: r.exception_resolved_at } : null,
  lastEventAt: r.last_event_at,
});

async function lockOrder(client: Tx, ws: string, id: string): Promise<OrderRow> {
  const { rows } = await client.query<OrderRow>('SELECT * FROM orders WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

const itemsOf = async (db: Db | Tx, ws: string, orderId: string) =>
  (await db.query<ItemRow>('SELECT * FROM order_items WHERE workspace_id = $1 AND order_id = $2 ORDER BY position, id', [ws, orderId])).rows;

const stockLines = (items: ItemRow[]): StockLine[] => items.map((i) => ({ orderItemId: i.id, productId: i.product_id, quantity: i.quantity }));

// ---- create and edit ---------------------------------------------------------------------------------------------------------------

interface ProductForOrder { id: string; sku: string; name: string; description: string | null; selling_price_aed: number; status: string; archived_at: string | null }

async function loadProducts(client: Tx, ws: string, ids: string[]): Promise<Map<string, ProductForOrder>> {
  const { rows } = await client.query<ProductForOrder>(
    'SELECT id, sku, name, description, selling_price_aed, status, archived_at FROM products WHERE workspace_id = $1 AND id = ANY($2::uuid[]) FOR SHARE', [ws, ids]);
  const map = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    const p = map.get(id);
    if (!p) throw badRequest('One of the products does not exist in this workspace');
    if (p.archived_at) throw new HttpError(409, `"${p.name}" is archived and cannot be ordered`, 'product_unavailable');
    if (p.status === 'rejected') throw new HttpError(409, `"${p.name}" is marked rejected and cannot be ordered`, 'product_unavailable');
  }
  return map;
}

function totalsOrThrow(lines: { unitPriceAed: number; quantity: number }[], discount: number, delivery: number) {
  try { return computeOrderTotals(lines, discount, delivery); } catch (e) {
    if (e instanceof OrderCalcError) throw badRequest(e.message);
    throw e;
  }
}

async function insertItems(client: Tx, ws: string, orderId: string, items: OrderInput['items'], products: Map<string, ProductForOrder>, totals: ReturnType<typeof computeOrderTotals>) {
  for (const [idx, it] of items.entries()) {
    const p = products.get(it.productId)!;
    await client.query(
      `INSERT INTO order_items (workspace_id, order_id, product_id, sku_snapshot, name_snapshot, description_snapshot, unit_price_aed, quantity, line_total_aed, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [ws, orderId, p.id, p.sku, p.name, p.description, p.selling_price_aed, it.quantity, totals.lines[idx]!.lineTotalAed, idx]);
  }
}

export interface CreateOptions { idempotencyKey?: string; source?: 'manual' | 'store_demo'; externalId?: string }

export async function createOrder(db: Db, ws: string, input: OrderInput, actor: Actor, opts: CreateOptions = {}) {
  const { phoneNorm } = norms(input.customerPhone, null);
  if (!phoneNorm) throw badRequest('A valid phone number is required');
  if (input.leadId) {
    const l = await db.query('SELECT 1 FROM leads WHERE workspace_id = $1 AND id = $2', [ws, input.leadId]);
    if (!l.rows[0]) throw badRequest('That lead does not exist in this workspace');
  }
  try {
    const id = await withTx(db, async (client) => {
      if (opts.idempotencyKey) {
        const prior = await client.query<{ id: string }>('SELECT id FROM orders WHERE workspace_id = $1 AND idempotency_key = $2', [ws, opts.idempotencyKey]);
        if (prior.rows[0]) return { id: prior.rows[0].id, reused: true };
      }
      const products = await loadProducts(client, ws, input.items.map((i) => i.productId));
      // Prices come from the catalogue, never from the client.
      const totals = totalsOrThrow(input.items.map((i) => ({ unitPriceAed: products.get(i.productId)!.selling_price_aed, quantity: i.quantity })), input.discountAed, input.deliveryChargeAed);
      const n = (await client.query<{ n: number }>(
        `INSERT INTO order_counters (workspace_id, next_number) VALUES ($1, 1002) ON CONFLICT (workspace_id) DO UPDATE SET next_number = order_counters.next_number + 1 RETURNING next_number - 1 AS n`, [ws])).rows[0]!.n;
      const orderNumber = `NX-${n}`;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO orders (workspace_id, order_number, source, external_id, customer_name, customer_phone, customer_phone_norm, customer_email, delivery_address, delivery_emirate, lead_id,
           subtotal_aed, discount_aed, delivery_charge_aed, total_aed, payment_method, notes, idempotency_key, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
        [ws, orderNumber, opts.source ?? 'manual', opts.externalId ?? null, input.customerName, input.customerPhone, phoneNorm, input.customerEmail ?? null, input.deliveryAddress, input.deliveryEmirate, input.leadId ?? null,
         totals.subtotalAed, totals.discountAed, totals.deliveryChargeAed, totals.totalAed, input.paymentMethod, input.notes ?? null, opts.idempotencyKey ?? null, actor.userId ?? null]);
      const orderId = ins.rows[0]!.id;
      await insertItems(client, ws, orderId, input.items, products, totals);
      await logEvent(client, ws, 'order', orderId, 'order.created', null, 'draft', actor, opts.source === 'store_demo' ? 'Imported from the DEMO store (sample data)' : null);
      await audit(client, { workspaceId: ws, actor, action: 'order.created', entityType: 'order', entityId: orderId, metadata: { orderNumber, totalAed: totals.totalAed, items: input.items.length, source: opts.source ?? 'manual' } });
      return { id: orderId, reused: false };
    });
    return { ...(await getOrderDetail(db, ws, id.id)), reused: id.reused };
  } catch (e) {
    // A concurrent request with the same idempotency key or external id won the race.
    if ((e as { code?: string }).code === '23505' && opts.idempotencyKey) {
      const prior = await db.query<{ id: string }>('SELECT id FROM orders WHERE workspace_id = $1 AND idempotency_key = $2', [ws, opts.idempotencyKey]);
      if (prior.rows[0]) return { ...(await getOrderDetail(db, ws, prior.rows[0].id)), reused: true };
    }
    throw e;
  }
}

export async function updateOrder(db: Db, ws: string, id: string, patch: z.infer<typeof orderPatch>, actor: Actor) {
  if (patch.leadId) {
    const l = await db.query('SELECT 1 FROM leads WHERE workspace_id = $1 AND id = $2', [ws, patch.leadId]);
    if (!l.rows[0]) throw badRequest('That lead does not exist in this workspace');
  }
  await withTx(db, async (client) => {
    const o = await lockOrder(client, ws, id);
    if (o.status !== 'draft') throw conflict(`Only a draft order can be edited. This order is ${ORDER_STATUS_LABEL[o.status]}.`, undefined, 'order_locked');
    let phoneNorm: string | undefined;
    if (patch.customerPhone !== undefined) phoneNorm = norms(patch.customerPhone, null).phoneNorm ?? undefined;
    const discount = patch.discountAed ?? o.discount_aed;
    const delivery = patch.deliveryChargeAed ?? o.delivery_charge_aed;

    let totals: ReturnType<typeof computeOrderTotals>;
    if (patch.items) {
      const products = await loadProducts(client, ws, patch.items.map((i) => i.productId));
      totals = totalsOrThrow(patch.items.map((i) => ({ unitPriceAed: products.get(i.productId)!.selling_price_aed, quantity: i.quantity })), discount, delivery);
      await client.query('DELETE FROM order_items WHERE workspace_id = $1 AND order_id = $2', [ws, id]);
      await insertItems(client, ws, id, patch.items, products, totals);
    } else {
      const items = await itemsOf(client, ws, id);
      totals = totalsOrThrow(items.map((i) => ({ unitPriceAed: i.unit_price_aed, quantity: i.quantity })), discount, delivery);
    }
    const v = <T>(x: T | undefined, cur: T): T => (x === undefined ? cur : x);
    await client.query(
      `UPDATE orders SET customer_name = $3, customer_phone = $4, customer_phone_norm = COALESCE($5, customer_phone_norm), customer_email = $6, delivery_address = $7, delivery_emirate = $8,
         lead_id = $9, subtotal_aed = $10, discount_aed = $11, delivery_charge_aed = $12, total_aed = $13, payment_method = $14, notes = $15, updated_at = now()
       WHERE workspace_id = $1 AND id = $2`,
      [ws, id, v(patch.customerName, o.customer_name), v(patch.customerPhone, o.customer_phone), phoneNorm ?? null, v(patch.customerEmail, o.customer_email), v(patch.deliveryAddress, o.delivery_address),
       v(patch.deliveryEmirate, o.delivery_emirate), v(patch.leadId, o.lead_id), totals.subtotalAed, totals.discountAed, totals.deliveryChargeAed, totals.totalAed, v(patch.paymentMethod, o.payment_method), v(patch.notes, o.notes)]);
    await logEvent(client, ws, 'order', id, 'order.edited', 'draft', 'draft', actor, patch.items ? 'Items re-priced from the catalogue' : null);
    await audit(client, { workspaceId: ws, actor, action: 'order.edited', entityType: 'order', entityId: id, metadata: { fields: Object.keys(patch), totalAed: totals.totalAed } });
  });
  return getOrderDetail(db, ws, id);
}

// ---- reading -----------------------------------------------------------------------------------------------------------------------

export interface OrderFilters { status?: string; paymentStatus?: string; emirate?: string; q?: string; from?: string; to?: string; limit?: number; offset?: number }

export async function listOrders(db: Db, ws: string, f: OrderFilters = {}) {
  const where = `o.workspace_id = $1 AND ($2::text IS NULL OR o.status = $2) AND ($3::text IS NULL OR o.payment_status = $3) AND ($4::text IS NULL OR o.delivery_emirate = $4)
    AND ($5::text IS NULL OR o.order_number ILIKE '%' || $5 || '%' OR o.customer_name ILIKE '%' || $5 || '%' OR ($8::text IS NOT NULL AND o.customer_phone_norm LIKE '%' || $8 || '%'))
    AND ($6::date IS NULL OR (o.created_at AT TIME ZONE 'Asia/Dubai')::date >= $6) AND ($7::date IS NULL OR (o.created_at AT TIME ZONE 'Asia/Dubai')::date <= $7)`;
  // A phone search works with or without the country code or the leading zero: 0501234567, 501234567 and +971 50 123 4567 all match.
  const digits = (f.q ?? '').replace(/\D/g, '').replace(/^(00)?971/, '').replace(/^0/, '');
  const args = [ws, f.status ?? null, f.paymentStatus ?? null, f.emirate ?? null, f.q || null, f.from ?? null, f.to ?? null, digits.length >= 5 ? digits : null];
  const [list, count] = await Promise.all([
    db.query<OrderRow & { item_count: number; units: number; shipment_status: string | null }>(
      `SELECT o.*, (SELECT count(*)::int FROM order_items i WHERE i.order_id = o.id) AS item_count, (SELECT coalesce(sum(quantity),0)::int FROM order_items i WHERE i.order_id = o.id) AS units,
         (SELECT s.status FROM shipments s WHERE s.order_id = o.id) AS shipment_status
       FROM orders o WHERE ${where} ORDER BY o.created_at DESC, o.order_number DESC LIMIT $9 OFFSET $10`, [...args, f.limit ?? 50, f.offset ?? 0]),
    db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders o WHERE ${where}`, args),
  ]);
  return {
    total: count.rows[0]!.n,
    orders: list.rows.map((r) => ({ ...mapOrder(r), itemCount: r.item_count, units: r.units, shipmentStatus: r.shipment_status })),
  };
}

export async function getOrderDetail(db: Db, ws: string, id: string) {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE workspace_id = $1 AND id = $2', [ws, id]);
  if (!rows[0]) throw notFound('Order');
  const [items, shipment, returns, complaints, history] = await Promise.all([
    itemsOf(db, ws, id),
    db.query<ShipmentRow>('SELECT * FROM shipments WHERE workspace_id = $1 AND order_id = $2', [ws, id]),
    db.query(`SELECT id, status, reason_code, refund_amount_aed, requested_at FROM returns WHERE workspace_id = $1 AND order_id = $2 ORDER BY requested_at DESC`, [ws, id]),
    db.query(`SELECT id, subject, status, severity, created_at FROM complaints WHERE workspace_id = $1 AND order_id = $2 ORDER BY created_at DESC`, [ws, id]),
    opsHistory(db, ws, 'order', id),
  ]);
  return {
    order: mapOrder(rows[0]),
    items: items.map(mapItem),
    shipment: shipment.rows[0] ? mapShipment(shipment.rows[0]) : null,
    returns: returns.rows.map((r) => ({ id: r.id as string, status: r.status as string, reasonCode: r.reason_code as string, refundAmountAed: r.refund_amount_aed as number, requestedAt: r.requested_at as string })),
    complaints: complaints.rows.map((r) => ({ id: r.id as string, subject: r.subject as string, status: r.status as string, severity: r.severity as string, createdAt: r.created_at as string })),
    history,
    snapshotNote: 'Item names, descriptions and prices are copied when the order is made. Later catalogue changes do not alter this order.',
  };
}

/**
 * What the customer may see: no internal notes, no payment notes, no supplier cost, no margin, no internal ids beyond the
 * order number. Safe to turn into a confirmation message or a tracking page.
 */
export async function customerView(db: Db, ws: string, id: string) {
  const d = await getOrderDetail(db, ws, id);
  const o = d.order;
  return {
    orderNumber: o.orderNumber, status: o.statusLabel, placedAt: o.createdAt,
    items: d.items.map((i) => ({ name: i.name, quantity: i.quantity, unitPriceAed: i.unitPriceAed, lineTotalAed: i.lineTotalAed })),
    subtotalAed: o.subtotalAed, discountAed: o.discountAed, deliveryChargeAed: o.deliveryChargeAed, totalAed: o.totalAed,
    paymentMethod: o.payment.method, paymentStatus: o.payment.status,
    delivery: { name: o.customer.name, address: o.delivery.address, emirate: o.delivery.emirate },
    tracking: d.shipment ? { carrier: d.shipment.carrier, trackingNumber: d.shipment.trackingNumber, status: d.shipment.status, expectedDeliveryDate: d.shipment.expectedDeliveryDate, simulated: d.shipment.simulated } : null,
  };
}

// ---- status transitions ------------------------------------------------------------------------------------------------------------

/** Sets the order status and writes the history and audit rows. The caller holds the row lock. */
export async function setStatus(client: Tx, ws: string, o: OrderRow, to: OrderStatus, actor: Actor, note: string | null, extra = ''): Promise<void> {
  await client.query(`UPDATE orders SET status = $3, updated_at = now() ${extra} WHERE workspace_id = $1 AND id = $2`, [ws, o.id, to]);
  await logEvent(client, ws, 'order', o.id, 'order.status', o.status, to, actor, note);
  await audit(client, { workspaceId: ws, actor, action: 'order.status_changed', entityType: 'order', entityId: o.id, metadata: { from: o.status, to } });
}

export async function transitionOrder(deps: OrderDeps, ws: string, orderId: string, to: OrderStatus, reason: string | undefined, actor: Actor) {
  const { db } = deps;
  if (!DIRECT_TRANSITION_TARGETS.includes(to)) {
    throw conflict(to === 'draft' ? 'An order cannot go back to draft' : 'Returns are handled from the order\'s Returns section, not by changing the status directly', undefined, 'use_returns_workflow');
  }
  if (to === 'cancelled' && (!reason || reason.length < 3)) throw badRequest('A reason is required to cancel an order');
  const carrierMode = to === 'shipped' ? await integrationMode(db, ws, 'shipping') : 'mock';

  const outcome = await withTx(db, async (client) => {
    const o = await lockOrder(client, ws, orderId);
    // A repeat of a transition that already happened is a no-op, so a double click or a retry is harmless.
    if (o.status === to) return { unchanged: true };
    if (!ORDER_TRANSITIONS[o.status].includes(to)) {
      throw conflict(`An order that is ${ORDER_STATUS_LABEL[o.status]} cannot be changed to ${ORDER_STATUS_LABEL[to]}`, { from: o.status, to, allowed: ORDER_TRANSITIONS[o.status] }, 'invalid_transition');
    }
    const items = await itemsOf(client, ws, orderId);
    const lines = stockLines(items);

    switch (to) {
      case 'confirmed':
        await reserveStock(client, ws, orderId, lines, actor);
        await setStatus(client, ws, o, to, actor, reason ?? null, ', confirmed_at = now()');
        break;
      case 'processing':
        await setStatus(client, ws, o, to, actor, reason ?? null);
        break;
      case 'ready_to_ship':
        await client.query(
          `INSERT INTO shipments (workspace_id, order_id, status, packed_at, packed_by) VALUES ($1,$2,'packed',now(),$3) ON CONFLICT (workspace_id, order_id) DO NOTHING`, [ws, orderId, actor.userId ?? null]);
        await logEvent(client, ws, 'shipment', (await client.query<{ id: string }>('SELECT id FROM shipments WHERE order_id = $1', [orderId])).rows[0]!.id, 'shipment.packed', null, 'packed', actor);
        await setStatus(client, ws, o, to, actor, reason ?? null);
        break;
      case 'shipped': {
        const sh = (await client.query<ShipmentRow>('SELECT * FROM shipments WHERE workspace_id = $1 AND order_id = $2 FOR UPDATE', [ws, orderId])).rows[0];
        if (!sh) throw conflict('The order has not been packed yet', undefined, 'not_packed');
        let tracking = sh.tracking_number, ref = sh.carrier_ref, carrier = sh.carrier, mode = sh.delivery_mode, days = 3;
        if (!tracking) {
          let booked;
          try {
            // The booking uses a fixed key per order. If anything after this fails and the request is retried, the carrier
            // returns the same booking instead of creating a second shipment.
            booked = await deps.providers.carrier(carrierMode).bookShipment({
              orderId, orderNumber: o.order_number, recipientName: o.customer_name, recipientPhone: o.customer_phone, address: o.delivery_address, emirate: o.delivery_emirate,
              parcels: items.map((i) => ({ name: i.name_snapshot, quantity: i.quantity })), codAmountAed: o.payment_method === 'cod' ? o.total_aed : null, idempotencyKey: `ship-${orderId}`,
            });
          } catch (e) {
            // Nothing has been written yet, so the order stays exactly as it was.
            await audit(db, { workspaceId: ws, actor, action: 'shipment.booking_failed', entityType: 'order', entityId: orderId, metadata: { reason: (e as Error).message } }).catch(() => {});
            throw providerFailure(e);
          }
          tracking = booked.trackingNumber; ref = booked.carrierRef; carrier = booked.carrier; mode = booked.delivery; days = booked.expectedDeliveryDays;
        }
        await shipStock(client, ws, orderId, lines, actor);
        await client.query(
          `UPDATE shipments SET status = 'in_transit', carrier = $3, tracking_number = $4, carrier_ref = $5, delivery_mode = $6, shipped_at = now(),
             expected_delivery_date = COALESCE(expected_delivery_date, $7::date), last_event_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`,
          [ws, sh.id, carrier, tracking, ref, mode, addDays(dubaiDate(), days)]);
        await logEvent(client, ws, 'shipment', sh.id, 'shipment.shipped', 'packed', 'in_transit', actor, mode === 'simulated' ? 'Booked with the MOCK carrier: no real parcel exists' : null);
        await setStatus(client, ws, o, to, actor, reason ?? null, ', shipped_at = now()');
        break;
      }
      case 'delivered': {
        const sh = (await client.query<ShipmentRow>('SELECT * FROM shipments WHERE workspace_id = $1 AND order_id = $2 FOR UPDATE', [ws, orderId])).rows[0];
        if (sh?.exception_kind && !sh.exception_resolved_at) throw conflict('Resolve the delivery exception before marking the order delivered', undefined, 'open_exception');
        if (sh) {
          await client.query(`UPDATE shipments SET status = 'delivered', delivered_at = now(), last_event_at = now(), updated_at = now() WHERE id = $1`, [sh.id]);
          await logEvent(client, ws, 'shipment', sh.id, 'shipment.delivered', sh.status, 'delivered', actor);
        }
        await setStatus(client, ws, o, to, actor, reason ?? null, ', delivered_at = now()');
        break;
      }
      case 'cancelled': {
        const released = await releaseStock(client, ws, orderId, lines, actor, `Order ${o.order_number} cancelled`);
        const sh = (await client.query<{ id: string }>(`UPDATE shipments SET status = 'cancelled', updated_at = now() WHERE workspace_id = $1 AND order_id = $2 AND status = 'packed' RETURNING id`, [ws, orderId])).rows[0];
        if (sh) await logEvent(client, ws, 'shipment', sh.id, 'shipment.cancelled', 'packed', 'cancelled', actor);
        await client.query('UPDATE orders SET cancel_reason = $3, cancelled_at = now() WHERE workspace_id = $1 AND id = $2', [ws, orderId, reason]);
        await setStatus(client, ws, o, to, actor, reason ?? null);
        await audit(client, { workspaceId: ws, actor, action: 'order.stock_released', entityType: 'order', entityId: orderId, metadata: { lines: released, wasReserved: RESERVED_STATUSES.includes(o.status) } });
        break;
      }
      default:
        throw conflict('That status change is not available', undefined, 'invalid_transition');
    }
    return { unchanged: false };
  });
  return { ...(await getOrderDetail(db, ws, orderId)), unchanged: outcome.unchanged };
}

/** Payment is recorded by a person. No payment service is contacted. */
export async function setPaymentStatus(db: Db, ws: string, id: string, status: 'unpaid' | 'paid', note: string | undefined, actor: Actor) {
  await withTx(db, async (client) => {
    const o = await lockOrder(client, ws, id);
    if (o.status === 'cancelled') throw conflict('A cancelled order\'s payment cannot be changed', undefined, 'order_locked');
    if (o.payment_status === 'partially_refunded' || o.payment_status === 'refunded') throw conflict('Payment status is controlled by the refund process for this order', undefined, 'refund_controls_payment');
    if (o.payment_status === status) return;
    await client.query('UPDATE orders SET payment_status = $3, payment_note = $4, updated_at = now() WHERE workspace_id = $1 AND id = $2', [ws, id, status, note ?? null]);
    await logEvent(client, ws, 'order', id, 'order.payment_recorded', o.payment_status, status, actor, note ?? 'Recorded by a person; no payment service was contacted');
    await audit(client, { workspaceId: ws, actor, action: 'order.payment_recorded', entityType: 'order', entityId: id, metadata: { from: o.payment_status, to: status } });
  });
  return getOrderDetail(db, ws, id);
}

// ---- shipments ---------------------------------------------------------------------------------------------------------------------

async function lockShipment(client: Tx, ws: string, orderId: string): Promise<{ order: OrderRow; shipment: ShipmentRow }> {
  const order = await lockOrder(client, ws, orderId);
  const sh = (await client.query<ShipmentRow>('SELECT * FROM shipments WHERE workspace_id = $1 AND order_id = $2 FOR UPDATE', [ws, orderId])).rows[0];
  if (!sh) throw notFound('Shipment');
  return { order, shipment: sh };
}

/** DEMO control: stands in for a carrier tracking update. Only possible for shipments booked with the mock carrier. */
export async function simulateShipmentEvent(deps: OrderDeps, ws: string, orderId: string, event: 'out_for_delivery' | 'delivered', actor: Actor) {
  if (event === 'delivered') {
    const { rows } = await deps.db.query<{ delivery_mode: string }>('SELECT delivery_mode FROM shipments WHERE workspace_id = $1 AND order_id = $2', [ws, orderId]);
    if (!rows[0]) throw notFound('Shipment');
    if (rows[0].delivery_mode !== 'simulated') throw conflict('Only simulated shipments can be updated by hand', undefined, 'not_simulated');
    return transitionOrder(deps, ws, orderId, 'delivered', 'Simulated carrier event (demo)', actor);
  }
  await withTx(deps.db, async (client) => {
    const { shipment } = await lockShipment(client, ws, orderId);
    if (shipment.delivery_mode !== 'simulated') throw conflict('Only simulated shipments can be updated by hand', undefined, 'not_simulated');
    if (shipment.status === 'out_for_delivery') return;
    if (shipment.status !== 'in_transit') throw conflict(`A ${shipment.status.replace('_', ' ')} shipment cannot go out for delivery`, undefined, 'invalid_shipment_state');
    await client.query(`UPDATE shipments SET status = 'out_for_delivery', last_event_at = now(), updated_at = now() WHERE id = $1`, [shipment.id]);
    await logEvent(client, ws, 'shipment', shipment.id, 'shipment.out_for_delivery', shipment.status, 'out_for_delivery', actor, 'Simulated carrier event (demo)');
  });
  return getOrderDetail(deps.db, ws, orderId);
}

export async function recordException(db: Db, ws: string, orderId: string, input: { kind: string; note: string }, actor: Actor) {
  await withTx(db, async (client) => {
    const { shipment } = await lockShipment(client, ws, orderId);
    if (shipment.status === 'exception' && !shipment.exception_resolved_at) throw conflict('This shipment already has an open exception. Resolve it first.', undefined, 'open_exception');
    if (!['in_transit', 'out_for_delivery'].includes(shipment.status)) throw conflict('Exceptions can only be recorded while the shipment is on its way', undefined, 'invalid_shipment_state');
    await client.query(
      `UPDATE shipments SET status = 'exception', exception_kind = $2, exception_note = $3, exception_at = now(), exception_resolved_at = NULL, last_event_at = now(), updated_at = now() WHERE id = $1`,
      [shipment.id, input.kind, input.note]);
    await logEvent(client, ws, 'shipment', shipment.id, 'shipment.exception', shipment.status, 'exception', actor, `${input.kind}: ${input.note}`);
    await audit(client, { workspaceId: ws, actor, action: 'shipment.exception_recorded', entityType: 'order', entityId: orderId, metadata: { kind: input.kind } });
  });
  return getOrderDetail(db, ws, orderId);
}

export async function resolveException(db: Db, ws: string, orderId: string, input: { note: string; expectedDeliveryDate?: string }, actor: Actor) {
  await withTx(db, async (client) => {
    const { shipment } = await lockShipment(client, ws, orderId);
    if (shipment.status !== 'exception') throw conflict('There is no open delivery exception on this shipment', undefined, 'no_exception');
    await client.query(
      `UPDATE shipments SET status = 'in_transit', exception_resolved_at = now(), expected_delivery_date = COALESCE($2::date, expected_delivery_date), last_event_at = now(), updated_at = now() WHERE id = $1`,
      [shipment.id, input.expectedDeliveryDate ?? null]);
    await logEvent(client, ws, 'shipment', shipment.id, 'shipment.exception_resolved', 'exception', 'in_transit', actor, input.note);
    await audit(client, { workspaceId: ws, actor, action: 'shipment.exception_resolved', entityType: 'order', entityId: orderId });
  });
  return getOrderDetail(db, ws, orderId);
}

/** Orders that need hands-on work, oldest first, with delay flags. */
export async function fulfilmentQueue(db: Db, ws: string, now = new Date()) {
  const { rows } = await db.query<OrderRow & { shipment: ShipmentRow | null; units: number }>(
    `SELECT o.*, to_jsonb(s) AS shipment, (SELECT coalesce(sum(quantity),0)::int FROM order_items i WHERE i.order_id = o.id) AS units
     FROM orders o LEFT JOIN shipments s ON s.workspace_id = o.workspace_id AND s.order_id = o.id
     WHERE o.workspace_id = $1 AND o.status IN ('confirmed','processing','ready_to_ship','shipped') ORDER BY o.created_at`, [ws]);
  const today = dubaiDate(now);
  const out = rows.map((r) => {
    const sh = r.shipment as unknown as ShipmentRow | null;
    const delayed = !!sh && ['in_transit', 'out_for_delivery'].includes(sh.status)
      && ((sh.expected_delivery_date !== null && sh.expected_delivery_date < today) || (sh.shipped_at !== null && now.getTime() - new Date(sh.shipped_at).getTime() > DELAYED_AFTER_DAYS * 86_400_000));
    return { ...mapOrder(r), units: r.units, shipment: sh ? mapShipment(sh) : null, delayed };
  });
  const by = (s: string) => out.filter((o) => o.status === s);
  return { toProcess: by('confirmed'), processing: by('processing'), readyToShip: by('ready_to_ship'), inTransit: by('shipped'), delayedCount: out.filter((o) => o.delayed).length };
}

export const DELAYED_AFTER_DAYS = 3;

// ---- store import (DEMO) ----------------------------------------------------------------------------------------------------------

/** Pulls orders from the store provider (DEMO sample orders only). Each is imported once: re-running skips what exists. */
export async function importStoreOrders(deps: OrderDeps, ws: string, actor: Actor) {
  const mode = await integrationMode(deps.db, ws, 'store');
  let incoming: ImportedOrder[];
  try { incoming = await deps.providers.store(mode).fetchNewOrders(); } catch (e) { throw providerFailure(e); }
  const result = { imported: 0, skipped: 0, errors: [] as { externalId: string; reason: string }[], demo: mode !== 'live' };
  for (const o of incoming) {
    const exists = await deps.db.query('SELECT 1 FROM orders WHERE workspace_id = $1 AND external_id = $2', [ws, o.externalId]);
    if (exists.rows[0]) { result.skipped += 1; continue; }
    try {
      const skus = o.lines.map((l) => l.sku);
      const found = await deps.db.query<{ id: string; sku: string }>('SELECT id, sku FROM products WHERE workspace_id = $1 AND sku = ANY($2::text[]) AND archived_at IS NULL', [ws, skus]);
      const bySku = new Map(found.rows.map((r) => [r.sku, r.id]));
      const missing = skus.filter((s) => !bySku.has(s));
      if (missing.length) { result.errors.push({ externalId: o.externalId, reason: `Unknown product SKU: ${missing.join(', ')}` }); continue; }
      await createOrder(deps.db, ws, {
        customerName: o.customerName, customerPhone: o.customerPhone, deliveryAddress: o.address, deliveryEmirate: o.emirate as OrderInput['deliveryEmirate'],
        items: o.lines.map((l) => ({ productId: bySku.get(l.sku)!, quantity: l.quantity })), discountAed: 0, deliveryChargeAed: o.deliveryChargeAed, paymentMethod: o.paymentMethod,
      }, actor, { source: 'store_demo', externalId: o.externalId });
      result.imported += 1;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') result.skipped += 1;
      else result.errors.push({ externalId: o.externalId, reason: e instanceof HttpError ? e.message : 'Could not import this order' });
    }
  }
  await audit(deps.db, { workspaceId: ws, actor, action: 'order.store_import', metadata: { imported: result.imported, skipped: result.skipped, errors: result.errors.length, demo: result.demo } });
  return result;
}
