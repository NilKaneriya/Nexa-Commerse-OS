import type pg from 'pg';
import type { Db } from '../db/pool.js';

export interface Actor {
  type: 'user' | 'service' | 'system';
  userId?: string;
}

export interface AuditEntry {
  workspaceId: string;
  actor: Actor;
  action: string;
  entityType?: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
}

/** Records a business-significant event. Never put secrets or full PII in metadata. */
export async function audit(db: Db | pg.PoolClient, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (workspace_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.workspaceId, e.actor.type, e.actor.userId ?? null, e.action, e.entityType ?? null, e.entityId ?? null, JSON.stringify(e.metadata ?? {})],
  );
}
