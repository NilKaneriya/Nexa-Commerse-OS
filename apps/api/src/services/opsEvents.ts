import type pg from 'pg';
import type { Db } from '../db/pool.js';
import type { Actor } from './audit.js';

export type OpsEntity = 'order' | 'shipment' | 'return' | 'complaint' | 'inventory';

/** One timeline for everything that happens to an order, shipment, return, complaint or stock line. */
export async function logEvent(
  db: Db | pg.PoolClient, ws: string, entityType: OpsEntity, entityId: string, event: string,
  from: string | null, to: string | null, actor: Actor, note?: string | null,
): Promise<void> {
  await db.query(
    `INSERT INTO ops_events (workspace_id, entity_type, entity_id, event, from_status, to_status, actor_type, actor_user_id, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ws, entityType, entityId, event, from, to, actor.type, actor.userId ?? null, note ?? null]);
}

export async function opsHistory(db: Db, ws: string, entityType: OpsEntity, entityId: string, limit = 100) {
  const { rows } = await db.query(
    `SELECT e.id, e.event, e.from_status, e.to_status, e.actor_type, e.note, e.created_at, u.display_name AS actor_name
     FROM ops_events e LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.workspace_id = $1 AND e.entity_type = $2 AND e.entity_id = $3 ORDER BY e.id DESC LIMIT $4`, [ws, entityType, entityId, limit]);
  return rows.map((r) => ({
    id: r.id as number, event: r.event as string, from: r.from_status as string | null, to: r.to_status as string | null,
    actor: r.actor_type === 'user' ? (r.actor_name as string | null) ?? 'A user' : (r.actor_type as string), note: r.note as string | null, at: r.created_at as string,
  }));
}
