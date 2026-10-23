import type { Role, complaintInput, complaintPatch } from '@nexa/shared';
import type { z } from 'zod';
import { withTx, type Db } from '../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { assertMember } from './leads.js';
import { logEvent, opsHistory } from './opsEvents.js';

const TRANSITIONS: Record<string, string[]> = {
  open: ['investigating', 'resolved', 'closed'],
  investigating: ['open', 'resolved', 'closed'],
  resolved: ['investigating', 'closed'],
  closed: [],
};

interface ComplaintRow {
  id: string; subject: string; description: string; category: string; severity: string; status: string; order_id: string | null; lead_id: string | null;
  assigned_to: string | null; resolution: string | null; created_at: string; updated_at: string; resolved_at: string | null;
  order_number?: string | null; assignee_name?: string | null; creator_name?: string | null;
}

const map = (r: ComplaintRow) => ({
  id: r.id, subject: r.subject, description: r.description, category: r.category, severity: r.severity, status: r.status,
  orderId: r.order_id, orderNumber: r.order_number ?? null, leadId: r.lead_id, assignedTo: r.assigned_to, assigneeName: r.assignee_name ?? null,
  resolution: r.resolution, createdBy: r.creator_name ?? null, createdAt: r.created_at, updatedAt: r.updated_at, resolvedAt: r.resolved_at,
  open: r.status === 'open' || r.status === 'investigating',
});

const SELECT = `SELECT c.*, o.order_number, a.display_name AS assignee_name, u.display_name AS creator_name FROM complaints c
  LEFT JOIN orders o ON o.workspace_id = c.workspace_id AND o.id = c.order_id LEFT JOIN users a ON a.id = c.assigned_to LEFT JOIN users u ON u.id = c.created_by`;

export async function listComplaints(db: Db, ws: string, f: { status?: string; open?: boolean; assignedTo?: string; orderId?: string } = {}) {
  const { rows } = await db.query<ComplaintRow>(
    `${SELECT} WHERE c.workspace_id = $1 AND ($2::text IS NULL OR c.status = $2) AND (NOT $3::boolean OR c.status IN ('open','investigating'))
       AND ($4::uuid IS NULL OR c.assigned_to = $4) AND ($5::uuid IS NULL OR c.order_id = $5)
     ORDER BY CASE c.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, c.created_at DESC LIMIT 200`,
    [ws, f.status ?? null, f.open ?? false, f.assignedTo ?? null, f.orderId ?? null]);
  return rows.map(map);
}

export async function getComplaint(db: Db, ws: string, id: string) {
  const { rows } = await db.query<ComplaintRow>(`${SELECT} WHERE c.workspace_id = $1 AND c.id = $2`, [ws, id]);
  if (!rows[0]) throw notFound('Complaint');
  return { complaint: map(rows[0]), history: await opsHistory(db, ws, 'complaint', id) };
}

export async function createComplaint(db: Db, ws: string, input: z.infer<typeof complaintInput>, actor: Actor) {
  await assertMember(db, ws, input.assignedTo);
  if (input.orderId) { const o = await db.query('SELECT 1 FROM orders WHERE workspace_id = $1 AND id = $2', [ws, input.orderId]); if (!o.rows[0]) throw badRequest('That order does not exist in this workspace'); }
  if (input.leadId) { const l = await db.query('SELECT 1 FROM leads WHERE workspace_id = $1 AND id = $2', [ws, input.leadId]); if (!l.rows[0]) throw badRequest('That lead does not exist in this workspace'); }
  const id = await withTx(db, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO complaints (workspace_id, subject, description, category, severity, order_id, lead_id, assigned_to, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [ws, input.subject, input.description, input.category, input.severity, input.orderId ?? null, input.leadId ?? null, input.assignedTo ?? null, actor.userId ?? null]);
    const cid = rows[0]!.id;
    await logEvent(client, ws, 'complaint', cid, 'complaint.created', null, 'open', actor);
    await audit(client, { workspaceId: ws, actor, action: 'complaint.created', entityType: 'complaint', entityId: cid, metadata: { severity: input.severity, orderId: input.orderId ?? null } });
    return cid;
  });
  return getComplaint(db, ws, id);
}

export async function updateComplaint(db: Db, ws: string, id: string, patch: z.infer<typeof complaintPatch>, role: Role, actor: Actor) {
  if (patch.assignedTo) await assertMember(db, ws, patch.assignedTo);
  // Closing a complaint ends the case for good, so it needs an admin or owner. A refused attempt is recorded.
  if (patch.status === 'closed' && role !== 'admin' && role !== 'owner') {
    await audit(db, { workspaceId: ws, actor, action: 'complaint.denied', entityType: 'complaint', entityId: id, metadata: { attempted: 'close', role } });
    throw forbidden('Only an admin or owner can close a complaint. The attempt has been recorded.');
  }
  await withTx(db, async (client) => {
    const cur = (await client.query<ComplaintRow>('SELECT * FROM complaints WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, id])).rows[0];
    if (!cur) throw notFound('Complaint');
    let status = cur.status;
    if (patch.status && patch.status !== cur.status) {
      if (!TRANSITIONS[cur.status]!.includes(patch.status)) throw conflict(`A ${cur.status} complaint cannot be changed to ${patch.status}`, { from: cur.status, to: patch.status }, 'invalid_transition');
      status = patch.status;
    }
    const resolution = patch.resolution ?? cur.resolution;
    if ((status === 'resolved' || status === 'closed') && !resolution) throw badRequest('A resolution is required to resolve or close a complaint');
    const finishing = (status === 'resolved' || status === 'closed') && !cur.resolved_at;
    await client.query(
      `UPDATE complaints SET status = $3, severity = $4, assigned_to = $5, resolution = $6, resolved_at = CASE WHEN $7::boolean THEN now() WHEN $3 IN ('open','investigating') THEN NULL ELSE resolved_at END, updated_at = now()
       WHERE workspace_id = $1 AND id = $2`,
      [ws, id, status, patch.severity ?? cur.severity, patch.assignedTo === undefined ? cur.assigned_to : patch.assignedTo, resolution, finishing]);
    if (status !== cur.status) await logEvent(client, ws, 'complaint', id, 'complaint.status', cur.status, status, actor, status === 'resolved' || status === 'closed' ? resolution : null);
    if (patch.assignedTo !== undefined && patch.assignedTo !== cur.assigned_to) await logEvent(client, ws, 'complaint', id, 'complaint.assigned', null, null, actor, patch.assignedTo ? 'Owner assigned' : 'Owner removed');
    if (patch.severity && patch.severity !== cur.severity) await logEvent(client, ws, 'complaint', id, 'complaint.severity', cur.severity, patch.severity, actor);
    await audit(client, { workspaceId: ws, actor, action: 'complaint.updated', entityType: 'complaint', entityId: id, metadata: { fields: Object.keys(patch), status } });
  });
  return getComplaint(db, ws, id);
}

export async function addComplaintNote(db: Db, ws: string, id: string, note: string, actor: Actor) {
  const { rows } = await db.query('SELECT 1 FROM complaints WHERE workspace_id = $1 AND id = $2', [ws, id]);
  if (!rows[0]) throw notFound('Complaint');
  await logEvent(db, ws, 'complaint', id, 'complaint.note', null, null, actor, note);
  await db.query('UPDATE complaints SET updated_at = now() WHERE workspace_id = $1 AND id = $2', [ws, id]);
  return getComplaint(db, ws, id);
}
