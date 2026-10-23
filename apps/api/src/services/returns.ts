import { RETURN_REASON_LABEL, RETURN_STATUS_LABEL, type Role, type approveReturnInput, type returnInput } from '@nexa/shared';
import type { z } from 'zod';
import type pg from 'pg';
import { withTx, type Db } from '../db/pool.js';
import { HttpError, conflict, forbidden, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { restockReturned } from './inventory.js';
import { assertMember } from './leads.js';
import { opsHistory, logEvent } from './opsEvents.js';
import { integrationMode, providerFailure, setStatus, type OrderDeps, type OrderRow } from './orders.js';

type Tx = pg.PoolClient;

const fils = (aed: number) => Math.round(aed * 100);
const aed = (f: number) => f / 100;

/**
 * Refunds, approvals and completions are for admins and owners. An operator who tries is refused, and the attempt is
 * written to the audit trail with who tried what.
 */
async function requireAdmin(db: Db, ws: string, role: Role, actor: Actor, action: string, returnId: string): Promise<void> {
  if (role === 'admin' || role === 'owner') return;
  await audit(db, { workspaceId: ws, actor, action: 'return.denied', entityType: 'return', entityId: returnId, metadata: { attempted: action, role } });
  throw forbidden('Only an admin or owner can do that. The attempt has been recorded.');
}

interface ReturnRow {
  id: string; order_id: string; kind: string; reason_code: string; reason_text: string | null; status: keyof typeof RETURN_STATUS_LABEL; refund_amount_aed: number; restock: boolean;
  assigned_to: string | null; requested_at: string; decided_by: string | null; decided_at: string | null; decision_note: string | null;
  refund_reference: string | null; refund_delivery: string | null; refund_at: string | null; completed_at: string | null;
}

/** Plain-language state, so "requested", "approved", "simulated" and "completed" are never confused. */
const STAGE_NOTE: Record<ReturnRow['status'], string> = {
  requested: 'Waiting for an admin to approve or reject. No refund has been made.',
  approved: 'Approved. No refund has been made yet.',
  rejected: 'Rejected. No refund will be made.',
  refund_simulated: 'SIMULATED refund. A demo payment provider accepted the instruction. No real money moved.',
  completed: 'Completed. Any refund shown was SIMULATED while payments are in demo mode.',
  withdrawn: 'Withdrawn. No refund will be made.',
};

const mapReturn = (r: ReturnRow & { order_number: string; assignee_name?: string | null; decider_name?: string | null; payment_mode?: string }) => ({
  id: r.id, orderId: r.order_id, orderNumber: r.order_number, kind: r.kind, reasonCode: r.reason_code, reasonLabel: RETURN_REASON_LABEL[r.reason_code as keyof typeof RETURN_REASON_LABEL] ?? r.reason_code,
  reasonText: r.reason_text, status: r.status, statusLabel: RETURN_STATUS_LABEL[r.status], stageNote: STAGE_NOTE[r.status],
  refundAmountAed: r.refund_amount_aed, restock: r.restock, assignedTo: r.assigned_to, assigneeName: r.assignee_name ?? null,
  requestedAt: r.requested_at, decidedAt: r.decided_at, decidedByName: r.decider_name ?? null, decisionNote: r.decision_note,
  refund: r.refund_reference ? { reference: r.refund_reference, simulated: r.refund_delivery !== 'live', at: r.refund_at } : null, completedAt: r.completed_at,
});

const SELECT_RETURN = `SELECT r.*, o.order_number, a.display_name AS assignee_name, d.display_name AS decider_name FROM returns r JOIN orders o ON o.workspace_id = r.workspace_id AND o.id = r.order_id
  LEFT JOIN users a ON a.id = r.assigned_to LEFT JOIN users d ON d.id = r.decided_by`;

async function lockReturn(client: Tx, ws: string, id: string): Promise<ReturnRow> {
  const { rows } = await client.query<ReturnRow>('SELECT * FROM returns WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, id]);
  if (!rows[0]) throw notFound('Return');
  return rows[0];
}

/** Money already refunded (simulated or completed) on an order, in fils, excluding one return. */
async function refundedFils(client: Tx | Db, ws: string, orderId: string, excludeId?: string): Promise<number> {
  const { rows } = await client.query<{ f: string }>(
    `SELECT coalesce(sum(round(refund_amount_aed * 100)),0)::text AS f FROM returns WHERE workspace_id = $1 AND order_id = $2 AND status IN ('refund_simulated','completed') AND ($3::uuid IS NULL OR id <> $3)`,
    [ws, orderId, excludeId ?? null]);
  return Number(rows[0]!.f);
}

export async function listReturns(db: Db, ws: string, f: { status?: string; open?: boolean } = {}) {
  const { rows } = await db.query<ReturnRow & { order_number: string }>(
    `${SELECT_RETURN} WHERE r.workspace_id = $1 AND ($2::text IS NULL OR r.status = $2)
       AND (NOT $3::boolean OR r.status IN ('requested','approved','refund_simulated')) ORDER BY r.requested_at DESC LIMIT 200`, [ws, f.status ?? null, f.open ?? false]);
  return rows.map(mapReturn);
}

export async function getReturn(db: Db, ws: string, id: string) {
  const { rows } = await db.query<ReturnRow & { order_number: string }>(`${SELECT_RETURN} WHERE r.workspace_id = $1 AND r.id = $2`, [ws, id]);
  if (!rows[0]) throw notFound('Return');
  const items = await db.query(
    `SELECT ri.id, ri.quantity, oi.name_snapshot, oi.sku_snapshot, oi.unit_price_aed FROM return_items ri JOIN order_items oi ON oi.workspace_id = ri.workspace_id AND oi.id = ri.order_item_id
     WHERE ri.workspace_id = $1 AND ri.return_id = $2 ORDER BY ri.id`, [ws, id]);
  const mode = await integrationMode(db, ws, 'payment');
  return {
    return: mapReturn(rows[0]),
    items: items.rows.map((i) => ({ id: i.id as string, name: i.name_snapshot as string, sku: i.sku_snapshot as string, quantity: i.quantity as number, unitPriceAed: i.unit_price_aed as number })),
    history: await opsHistory(db, ws, 'return', id),
    paymentMode: mode === 'live' ? 'live' : 'demo',
  };
}

export async function requestReturn(db: Db, ws: string, orderId: string, input: z.infer<typeof returnInput>, actor: Actor) {
  const id = await withTx(db, async (client) => {
    const order = (await client.query<OrderRow>('SELECT * FROM orders WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, orderId])).rows[0];
    if (!order) throw notFound('Order');
    if (order.status !== 'delivered') throw conflict(`Only a delivered order can have a return. This order is ${order.status.replace('_', ' ')}.`, undefined, 'order_not_delivered');

    const items = (await client.query<{ id: string; quantity: number; unit_price_aed: number }>('SELECT id, quantity, unit_price_aed FROM order_items WHERE workspace_id = $1 AND order_id = $2', [ws, orderId])).rows;
    const byId = new Map(items.map((i) => [i.id, i]));
    const already = (await client.query<{ order_item_id: string; q: number }>(
      `SELECT ri.order_item_id, sum(ri.quantity)::int AS q FROM return_items ri JOIN returns r ON r.id = ri.return_id
       WHERE r.workspace_id = $1 AND r.order_id = $2 AND r.status NOT IN ('rejected','withdrawn') GROUP BY ri.order_item_id`, [ws, orderId])).rows;
    const returned = new Map(already.map((a) => [a.order_item_id, a.q]));

    let valueFils = 0;
    for (const it of input.items) {
      const line = byId.get(it.orderItemId);
      if (!line) throw new HttpError(400, 'One of the items does not belong to this order', 'bad_request');
      const left = line.quantity - (returned.get(it.orderItemId) ?? 0);
      if (it.quantity > left) throw conflict(`Only ${left} unit(s) of that item can still be returned`, { orderItemId: it.orderItemId, left }, 'quantity_exceeds_order');
      valueFils += fils(line.unit_price_aed) * it.quantity;
    }
    // The goods value is reduced by the same share of any order discount, so a refund can never exceed what was paid for the goods.
    const subtotal = fils(order.subtotal_aed);
    const goodsFils = subtotal > 0 ? Math.round(valueFils * (subtotal - fils(order.discount_aed)) / subtotal) : valueFils;
    const remaining = fils(order.total_aed) - (await refundedFils(client, ws, orderId));
    const requested = input.refundAmountAed !== undefined ? fils(input.refundAmountAed) : goodsFils;
    if (requested > remaining) throw conflict(`The refund cannot exceed what is left to refund on this order (AED ${aed(Math.max(remaining, 0)).toFixed(2)})`, { maxAed: aed(Math.max(remaining, 0)) }, 'refund_exceeds_order');
    if (requested <= 0) throw conflict('Nothing is left to refund on this order', undefined, 'nothing_to_refund');

    let ret: { id: string };
    try {
      ret = (await client.query<{ id: string }>(
        `INSERT INTO returns (workspace_id, order_id, kind, reason_code, reason_text, refund_amount_aed, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [ws, orderId, input.kind, input.reasonCode, input.reasonText ?? null, aed(requested), actor.userId ?? null])).rows[0]!;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw conflict('This order already has an open return', undefined, 'return_already_open');
      throw e;
    }
    for (const it of input.items) await client.query('INSERT INTO return_items (workspace_id, return_id, order_item_id, quantity) VALUES ($1,$2,$3,$4)', [ws, ret.id, it.orderItemId, it.quantity]);
    await setStatus(client, ws, order, 'return_requested', actor, `Return requested: ${input.reasonCode}`);
    await logEvent(client, ws, 'return', ret.id, 'return.requested', null, 'requested', actor, input.reasonText ?? input.reasonCode);
    await audit(client, { workspaceId: ws, actor, action: 'return.requested', entityType: 'return', entityId: ret.id, metadata: { orderId, refundAmountAed: aed(requested) } });
    return ret.id;
  });
  return getReturn(db, ws, id);
}

/** Returns the order to delivered after a return ends without a refund (rejected or withdrawn). */
async function backToDelivered(client: Tx, ws: string, orderId: string, actor: Actor, note: string) {
  const order = (await client.query<OrderRow>('SELECT * FROM orders WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, orderId])).rows[0]!;
  if (order.status === 'return_requested') await setStatus(client, ws, order, 'delivered', actor, note);
}

export async function approveReturn(db: Db, ws: string, id: string, input: z.infer<typeof approveReturnInput>, role: Role, actor: Actor) {
  await requireAdmin(db, ws, role, actor, 'approve', id);
  await withTx(db, async (client) => {
    const r = await lockReturn(client, ws, id);
    if (r.status === 'approved') return; // repeat: already approved, nothing to do
    // One atomic claim: only a request can be approved, whoever else is acting at the same moment.
    const claim = await client.query(
      `UPDATE returns SET status = 'approved', decided_by = $3, decided_at = now(), decision_note = $4, restock = $5 WHERE workspace_id = $1 AND id = $2 AND status = 'requested' RETURNING id`,
      [ws, id, actor.userId ?? null, input.note ?? null, input.restock]);
    if (!claim.rows[0]) throw conflict(`A return that is ${r.status.replace('_', ' ')} cannot be approved`, { status: r.status }, 'invalid_return_state');
    await logEvent(client, ws, 'return', id, 'return.approved', 'requested', 'approved', actor, input.note ?? null);
    await audit(client, { workspaceId: ws, actor, action: 'return.approved', entityType: 'return', entityId: id, metadata: { restock: input.restock } });
  });
  return getReturn(db, ws, id);
}

export async function rejectReturn(db: Db, ws: string, id: string, note: string, role: Role, actor: Actor) {
  await requireAdmin(db, ws, role, actor, 'reject', id);
  await withTx(db, async (client) => {
    const r = await lockReturn(client, ws, id);
    if (r.status === 'rejected') return;
    const claim = await client.query(
      `UPDATE returns SET status = 'rejected', decided_by = $3, decided_at = now(), decision_note = $4 WHERE workspace_id = $1 AND id = $2 AND status IN ('requested','approved') RETURNING id`, [ws, id, actor.userId ?? null, note]);
    if (!claim.rows[0]) throw conflict(`A return that is ${r.status.replace('_', ' ')} cannot be rejected`, { status: r.status }, 'invalid_return_state');
    await logEvent(client, ws, 'return', id, 'return.rejected', r.status, 'rejected', actor, note);
    await backToDelivered(client, ws, r.order_id, actor, 'Return rejected');
    await audit(client, { workspaceId: ws, actor, action: 'return.rejected', entityType: 'return', entityId: id });
  });
  return getReturn(db, ws, id);
}

/** The person who asked can take the request back before it is processed. */
export async function withdrawReturn(db: Db, ws: string, id: string, actor: Actor) {
  await withTx(db, async (client) => {
    const r = await lockReturn(client, ws, id);
    if (r.status === 'withdrawn') return;
    const claim = await client.query(`UPDATE returns SET status = 'withdrawn' WHERE workspace_id = $1 AND id = $2 AND status IN ('requested','approved') RETURNING id`, [ws, id]);
    if (!claim.rows[0]) throw conflict(`A return that is ${r.status.replace('_', ' ')} cannot be withdrawn`, { status: r.status }, 'invalid_return_state');
    await logEvent(client, ws, 'return', id, 'return.withdrawn', r.status, 'withdrawn', actor);
    await backToDelivered(client, ws, r.order_id, actor, 'Return withdrawn');
    await audit(client, { workspaceId: ws, actor, action: 'return.withdrawn', entityType: 'return', entityId: id });
  });
  return getReturn(db, ws, id);
}

/**
 * Asks the payment provider to refund. In demo mode the provider is a mock: the result is labelled SIMULATED and no real
 * money moves. Safeguards: admin/owner only; only an approved return; the order must be recorded as paid; the amount can
 * never push total refunds above the order total; the provider is called at most once per return (fixed idempotency key
 * plus a row lock), so a double click or a retry cannot refund twice.
 */
export async function processRefund(deps: OrderDeps, ws: string, id: string, role: Role, actor: Actor) {
  const { db } = deps;
  await requireAdmin(db, ws, role, actor, 'refund', id);
  const mode = await integrationMode(db, ws, 'payment');
  await withTx(db, async (client) => {
    const r = await lockReturn(client, ws, id);
    if (r.status === 'refund_simulated' || r.status === 'completed') return; // already processed: repeat is a no-op
    if (r.status !== 'approved') throw conflict(`Only an approved return can be refunded. This one is ${r.status.replace('_', ' ')}.`, { status: r.status }, 'invalid_return_state');
    const order = (await client.query<OrderRow>('SELECT * FROM orders WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, r.order_id])).rows[0]!;
    if (order.payment_status === 'unpaid') throw conflict('This order is not recorded as paid, so there is nothing to refund. Record the payment first, or reject the return.', undefined, 'order_unpaid');
    const already = await refundedFils(client, ws, r.order_id, id);
    const amount = fils(r.refund_amount_aed);
    if (already + amount > fils(order.total_aed)) {
      await audit(db, { workspaceId: ws, actor, action: 'return.refund_blocked', entityType: 'return', entityId: id, metadata: { reason: 'exceeds_order_total' } }).catch(() => {});
      throw conflict('This refund would take total refunds above the order total, so it was blocked', { orderTotalAed: order.total_aed, alreadyRefundedAed: aed(already) }, 'refund_exceeds_order');
    }
    let accepted;
    try {
      accepted = await deps.providers.payment(mode).refund({ returnId: id, orderNumber: order.order_number, amountAed: aed(amount), idempotencyKey: `refund-${id}` });
    } catch (e) {
      throw providerFailure(e); // the return stays approved; nothing was recorded as refunded
    }
    await client.query(`UPDATE returns SET status = 'refund_simulated', refund_reference = $3, refund_delivery = $4, refund_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id, accepted.reference, accepted.delivery]);
    const total = already + amount;
    await client.query(`UPDATE orders SET payment_status = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, r.order_id, total >= fils(order.total_aed) ? 'refunded' : 'partially_refunded']);
    await logEvent(client, ws, 'return', id, 'return.refund_simulated', 'approved', 'refund_simulated', actor, accepted.delivery === 'simulated' ? `SIMULATED refund ${accepted.reference}. No real money moved.` : accepted.reference);
    await audit(client, { workspaceId: ws, actor, action: 'return.refund_processed', entityType: 'return', entityId: id, metadata: { amountAed: aed(amount), delivery: accepted.delivery } });
  });
  return getReturn(db, ws, id);
}

/** Closes the case: goods received (optionally restocked) and the order is marked returned. Requires the refund step first. */
export async function completeReturn(db: Db, ws: string, id: string, note: string | undefined, role: Role, actor: Actor) {
  await requireAdmin(db, ws, role, actor, 'complete', id);
  await withTx(db, async (client) => {
    const r = await lockReturn(client, ws, id);
    if (r.status === 'completed') return;
    if (r.status !== 'refund_simulated') throw conflict(`A return must have its refund processed before it can be completed. This one is ${r.status.replace('_', ' ')}.`, { status: r.status }, 'invalid_return_state');
    await client.query(`UPDATE returns SET status = 'completed', completed_at = now(), decision_note = COALESCE($3, decision_note) WHERE workspace_id = $1 AND id = $2`, [ws, id, note ?? null]);
    if (r.restock) {
      const lines = (await client.query<{ id: string; product_id: string; quantity: number }>(
        `SELECT ri.id, oi.product_id, ri.quantity FROM return_items ri JOIN order_items oi ON oi.workspace_id = ri.workspace_id AND oi.id = ri.order_item_id WHERE ri.workspace_id = $1 AND ri.return_id = $2`, [ws, id])).rows;
      await restockReturned(client, ws, r.order_id, lines.map((l) => ({ returnItemId: l.id, productId: l.product_id, quantity: l.quantity })), actor);
    }
    const order = (await client.query<OrderRow>('SELECT * FROM orders WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, r.order_id])).rows[0]!;
    if (order.status === 'return_requested') await setStatus(client, ws, order, 'returned', actor, 'Return completed');
    await logEvent(client, ws, 'return', id, 'return.completed', 'refund_simulated', 'completed', actor, note ?? null);
    await audit(client, { workspaceId: ws, actor, action: 'return.completed', entityType: 'return', entityId: id, metadata: { restocked: r.restock } });
  });
  return getReturn(db, ws, id);
}

export async function assignReturn(db: Db, ws: string, id: string, userId: string | null, actor: Actor) {
  await assertMember(db, ws, userId);
  const { rows } = await db.query<{ status: string }>('UPDATE returns SET assigned_to = $3 WHERE workspace_id = $1 AND id = $2 RETURNING status', [ws, id, userId]);
  if (!rows[0]) throw notFound('Return');
  await logEvent(db, ws, 'return', id, 'return.assigned', null, null, actor, userId ? 'Owner assigned' : 'Owner removed');
  await audit(db, { workspaceId: ws, actor, action: 'return.assigned', entityType: 'return', entityId: id, metadata: { userId } });
  return getReturn(db, ws, id);
}
