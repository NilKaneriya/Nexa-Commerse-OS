import { randomUUID } from 'node:crypto';
import type { inventoryAdjustInput } from '@nexa/shared';
import type { z } from 'zod';
import type pg from 'pg';
import { withTx, type Db } from '../db/pool.js';
import { HttpError, badRequest, conflict, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { logEvent } from './opsEvents.js';

type Tx = pg.PoolClient;

/** Sellable units = on hand minus reserved. `null` when the product has no inventory record at all. */
export async function availableStock(db: Db | Tx, ws: string, productId: string): Promise<number | null> {
  const { rows } = await db.query<{ available: number }>(
    'SELECT on_hand - reserved AS available FROM inventory_items WHERE workspace_id = $1 AND product_id = $2', [ws, productId]);
  return rows[0] ? rows[0].available : null;
}

export interface MovementInput {
  ws: string; productId: string; kind: 'receive' | 'adjust' | 'count' | 'reserve' | 'release' | 'ship' | 'return_restock';
  quantity: number; onHandAfter: number; reservedAfter: number; orderId?: string | null; refId: string; reason?: string | null; actor: Actor;
}

async function recordMovement(client: Tx, m: MovementInput): Promise<void> {
  await client.query(
    `INSERT INTO inventory_movements (workspace_id, product_id, kind, quantity, on_hand_after, reserved_after, order_id, ref_id, reason, actor_type, actor_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [m.ws, m.productId, m.kind, m.quantity, m.onHandAfter, m.reservedAfter, m.orderId ?? null, m.refId, m.reason ?? null, m.actor.type, m.actor.userId ?? null]);
}

export interface StockLine { orderItemId: string; productId: string; quantity: number }

/**
 * Reserves stock for every line of an order, all or nothing. Each line is one guarded UPDATE: it only succeeds while
 * on_hand - reserved >= quantity, and the row lock it takes makes concurrent orders queue up instead of overselling.
 * Lines are processed in product-id order so two orders can never deadlock each other.
 * Idempotent: a line that already has a reserve movement is skipped.
 */
export async function reserveStock(client: Tx, ws: string, orderId: string, lines: StockLine[], actor: Actor): Promise<void> {
  for (const line of [...lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
    const done = await client.query('SELECT 1 FROM inventory_movements WHERE workspace_id = $1 AND kind = $2 AND ref_id = $3', [ws, 'reserve', line.orderItemId]);
    if (done.rows[0]) continue;
    const upd = await client.query<{ on_hand: number; reserved: number }>(
      `UPDATE inventory_items SET reserved = reserved + $3, updated_at = now()
       WHERE workspace_id = $1 AND product_id = $2 AND on_hand - reserved >= $3 RETURNING on_hand, reserved`, [ws, line.productId, line.quantity]);
    if (!upd.rows[0]) {
      const info = await client.query<{ name: string; available: number | null }>(
        `SELECT p.name, i.on_hand - i.reserved AS available FROM products p LEFT JOIN inventory_items i ON i.workspace_id = p.workspace_id AND i.product_id = p.id
         WHERE p.workspace_id = $1 AND p.id = $2`, [ws, line.productId]);
      const available = info.rows[0]?.available ?? 0;
      throw conflict(`Not enough stock for "${info.rows[0]?.name ?? 'a product'}": ${available} available, ${line.quantity} needed`,
        { productId: line.productId, requested: line.quantity, available }, 'insufficient_stock');
    }
    await recordMovement(client, { ws, productId: line.productId, kind: 'reserve', quantity: line.quantity, onHandAfter: upd.rows[0].on_hand, reservedAfter: upd.rows[0].reserved, orderId, refId: line.orderItemId, actor });
  }
}

/** Gives back what an order still holds: lines that were reserved and neither released nor shipped yet. Idempotent. */
export async function releaseStock(client: Tx, ws: string, orderId: string, lines: StockLine[], actor: Actor, reason: string): Promise<number> {
  let released = 0;
  for (const line of [...lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
    const { rows } = await client.query<{ kind: string }>(
      `SELECT kind FROM inventory_movements WHERE workspace_id = $1 AND ref_id = $2 AND kind IN ('reserve','release','ship')`, [ws, line.orderItemId]);
    const kinds = new Set(rows.map((r) => r.kind));
    if (!kinds.has('reserve') || kinds.has('release') || kinds.has('ship')) continue;
    const upd = await client.query<{ on_hand: number; reserved: number }>(
      `UPDATE inventory_items SET reserved = reserved - $3, updated_at = now(),
         low_stock_alerted_at = CASE WHEN on_hand - (reserved - $3) > reorder_level THEN NULL ELSE low_stock_alerted_at END
       WHERE workspace_id = $1 AND product_id = $2 AND reserved >= $3 RETURNING on_hand, reserved`, [ws, line.productId, line.quantity]);
    if (!upd.rows[0]) throw new HttpError(500, 'Inventory is out of step with the order: could not release a reservation', 'inventory_inconsistent');
    await recordMovement(client, { ws, productId: line.productId, kind: 'release', quantity: line.quantity, onHandAfter: upd.rows[0].on_hand, reservedAfter: upd.rows[0].reserved, orderId, refId: line.orderItemId, reason, actor });
    released += 1;
  }
  return released;
}

/** Takes shipped units out of stock: on hand and reserved both go down. Idempotent per order line. */
export async function shipStock(client: Tx, ws: string, orderId: string, lines: StockLine[], actor: Actor): Promise<void> {
  for (const line of [...lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
    const { rows } = await client.query<{ kind: string }>(
      `SELECT kind FROM inventory_movements WHERE workspace_id = $1 AND ref_id = $2 AND kind IN ('reserve','release','ship')`, [ws, line.orderItemId]);
    const kinds = new Set(rows.map((r) => r.kind));
    if (kinds.has('ship')) continue;
    if (!kinds.has('reserve') || kinds.has('release')) throw conflict('Stock is not reserved for this order, so it cannot be shipped', undefined, 'not_reserved');
    const upd = await client.query<{ on_hand: number; reserved: number }>(
      `UPDATE inventory_items SET on_hand = on_hand - $3, reserved = reserved - $3, updated_at = now()
       WHERE workspace_id = $1 AND product_id = $2 AND reserved >= $3 AND on_hand >= $3 RETURNING on_hand, reserved`, [ws, line.productId, line.quantity]);
    if (!upd.rows[0]) throw new HttpError(500, 'Inventory is out of step with the order: could not ship the reserved units', 'inventory_inconsistent');
    await recordMovement(client, { ws, productId: line.productId, kind: 'ship', quantity: line.quantity, onHandAfter: upd.rows[0].on_hand, reservedAfter: upd.rows[0].reserved, orderId, refId: line.orderItemId, actor });
  }
}

/** Puts returned units back on the shelf. Idempotent per return line. */
export async function restockReturned(client: Tx, ws: string, orderId: string, lines: { returnItemId: string; productId: string; quantity: number }[], actor: Actor): Promise<number> {
  let n = 0;
  for (const line of [...lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
    const done = await client.query('SELECT 1 FROM inventory_movements WHERE workspace_id = $1 AND kind = $2 AND ref_id = $3', [ws, 'return_restock', line.returnItemId]);
    if (done.rows[0]) continue;
    await client.query(`INSERT INTO inventory_items (workspace_id, product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [ws, line.productId]);
    const upd = await client.query<{ on_hand: number; reserved: number }>(
      `UPDATE inventory_items SET on_hand = on_hand + $3, updated_at = now(),
         low_stock_alerted_at = CASE WHEN (on_hand + $3) - reserved > reorder_level THEN NULL ELSE low_stock_alerted_at END
       WHERE workspace_id = $1 AND product_id = $2 RETURNING on_hand, reserved`, [ws, line.productId, line.quantity]);
    await recordMovement(client, { ws, productId: line.productId, kind: 'return_restock', quantity: line.quantity, onHandAfter: upd.rows[0]!.on_hand, reservedAfter: upd.rows[0]!.reserved, orderId, refId: line.returnItemId, reason: 'Returned goods put back in stock', actor });
    n += 1;
  }
  return n;
}

// ---- views and manual changes -------------------------------------------------------------------------------------------------

export interface InventoryRow {
  productId: string; sku: string; name: string; category: string | null; archived: boolean;
  onHand: number; reserved: number; available: number; reorderLevel: number; tracked: boolean; lowStock: boolean; outOfStock: boolean;
}

export async function listInventory(db: Db, ws: string, opts: { q?: string; lowOnly?: boolean; includeArchived?: boolean } = {}): Promise<InventoryRow[]> {
  const { rows } = await db.query(
    `SELECT p.id, p.sku, p.name, p.category, p.archived_at, i.on_hand, i.reserved, i.reorder_level
     FROM products p LEFT JOIN inventory_items i ON i.workspace_id = p.workspace_id AND i.product_id = p.id
     WHERE p.workspace_id = $1 AND ($2::boolean OR p.archived_at IS NULL)
       AND ($3::text IS NULL OR p.name ILIKE '%' || $3 || '%' OR p.sku ILIKE '%' || $3 || '%')
     ORDER BY p.name`, [ws, opts.includeArchived ?? false, opts.q || null]);
  const mapped = rows.map((r): InventoryRow => {
    const tracked = r.on_hand !== null;
    const onHand = r.on_hand ?? 0, reserved = r.reserved ?? 0, reorderLevel = r.reorder_level ?? 5;
    const available = onHand - reserved;
    return { productId: r.id, sku: r.sku, name: r.name, category: r.category, archived: !!r.archived_at, onHand, reserved, available, reorderLevel, tracked, lowStock: tracked && available <= reorderLevel, outOfStock: tracked && available <= 0 };
  });
  return opts.lowOnly ? mapped.filter((r) => r.lowStock) : mapped;
}

async function assertProduct(db: Db | Tx, ws: string, productId: string) {
  const { rows } = await db.query('SELECT 1 FROM products WHERE workspace_id = $1 AND id = $2', [ws, productId]);
  if (!rows[0]) throw notFound('Product');
}

/** Receive, remove or count stock by hand. Never below zero, never below what is already reserved for orders. */
export async function adjustInventory(db: Db, ws: string, productId: string, input: z.infer<typeof inventoryAdjustInput>, actor: Actor) {
  await assertProduct(db, ws, productId);
  return withTx(db, async (client) => {
    await client.query('INSERT INTO inventory_items (workspace_id, product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ws, productId]);
    const cur = (await client.query<{ on_hand: number; reserved: number; reorder_level: number }>(
      'SELECT on_hand, reserved, reorder_level FROM inventory_items WHERE workspace_id = $1 AND product_id = $2 FOR UPDATE', [ws, productId])).rows[0]!;
    const next = input.setOnHand !== undefined ? input.setOnHand : cur.on_hand + (input.delta ?? 0);
    if (next < 0) throw badRequest(`Stock cannot go below zero (on hand ${cur.on_hand}, change ${input.delta})`);
    if (next < cur.reserved) throw conflict(`${cur.reserved} units are reserved for open orders, so on hand cannot go below ${cur.reserved}. Cancel or ship those orders first.`, { reserved: cur.reserved }, 'below_reserved');
    const delta = next - cur.on_hand;
    if (delta === 0) return { productId, onHand: cur.on_hand, reserved: cur.reserved, available: cur.on_hand - cur.reserved, unchanged: true };
    await client.query(
      `UPDATE inventory_items SET on_hand = $3, updated_at = now(),
         low_stock_alerted_at = CASE WHEN $3 - reserved > reorder_level THEN NULL ELSE low_stock_alerted_at END
       WHERE workspace_id = $1 AND product_id = $2`, [ws, productId, next]);
    await recordMovement(client, { ws, productId, kind: input.setOnHand !== undefined ? 'count' : (delta > 0 ? 'receive' : 'adjust'), quantity: delta, onHandAfter: next, reservedAfter: cur.reserved, refId: randomUUID(), reason: input.reason, actor });
    await audit(client, { workspaceId: ws, actor, action: 'inventory.adjusted', entityType: 'product', entityId: productId, metadata: { delta, from: cur.on_hand, to: next } });
    await logEvent(client, ws, 'inventory', productId, 'inventory.adjusted', null, null, actor, `${delta > 0 ? '+' : ''}${delta}: ${input.reason}`);
    return { productId, onHand: next, reserved: cur.reserved, available: next - cur.reserved, unchanged: false };
  });
}

export async function setReorderLevel(db: Db, ws: string, productId: string, reorderLevel: number, actor: Actor) {
  await assertProduct(db, ws, productId);
  await db.query('INSERT INTO inventory_items (workspace_id, product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ws, productId]);
  await db.query(
    `UPDATE inventory_items SET reorder_level = $3, updated_at = now(),
       low_stock_alerted_at = CASE WHEN on_hand - reserved > $3 THEN NULL ELSE low_stock_alerted_at END
     WHERE workspace_id = $1 AND product_id = $2`, [ws, productId, reorderLevel]);
  await audit(db, { workspaceId: ws, actor, action: 'inventory.reorder_level_set', entityType: 'product', entityId: productId, metadata: { reorderLevel } });
  return { productId, reorderLevel };
}

export async function listMovements(db: Db, ws: string, productId: string, limit = 50) {
  await assertProduct(db, ws, productId);
  const { rows } = await db.query(
    `SELECT m.id, m.kind, m.quantity, m.on_hand_after, m.reserved_after, m.order_id, o.order_number, m.reason, m.actor_type, m.created_at, u.display_name AS actor_name
     FROM inventory_movements m LEFT JOIN orders o ON o.workspace_id = m.workspace_id AND o.id = m.order_id LEFT JOIN users u ON u.id = m.actor_user_id
     WHERE m.workspace_id = $1 AND m.product_id = $2 ORDER BY m.created_at DESC, m.id DESC LIMIT $3`, [ws, productId, limit]);
  return rows.map((r) => ({
    id: r.id as string, kind: r.kind as string, quantity: r.quantity as number, onHandAfter: r.on_hand_after as number, reservedAfter: r.reserved_after as number,
    orderId: r.order_id as string | null, orderNumber: r.order_number as string | null, reason: r.reason as string | null,
    actor: r.actor_type === 'user' ? (r.actor_name as string | null) ?? 'A user' : (r.actor_type as string), createdAt: r.created_at as string,
  }));
}
