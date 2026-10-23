import {
  ContactError, normalizeEmail, normalizePhone,
  type LeadInput, type LeadPatch, type PipelineStage, type TaskInput,
} from '@nexa/shared';
import type { z } from 'zod';
import type { taskPatch } from '@nexa/shared';
import type { Db } from '../db/pool.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';

// ---- helpers ---------------------------------------------------------------

export async function assertMember(db: Db, ws: string, userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  const { rows } = await db.query(
    `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.user_id = $2 AND u.is_active`, [ws, userId]);
  if (!rows[0]) throw badRequest('That person is not an active member of this workspace');
}

async function assertProduct(db: Db, ws: string, productId: string | null | undefined): Promise<void> {
  if (!productId) return;
  const { rows } = await db.query('SELECT 1 FROM products WHERE workspace_id = $1 AND id = $2', [ws, productId]);
  if (!rows[0]) throw badRequest('That product does not exist in this workspace');
}

export function norms(phone: string | null | undefined, email: string | null | undefined) {
  try {
    return { phoneNorm: normalizePhone(phone), emailNorm: normalizeEmail(email) };
  } catch (e) {
    if (e instanceof ContactError) throw badRequest(e.message);
    throw e;
  }
}

export interface DuplicateMatch { id: string; name: string; stage: string; matchedOn: ('phone' | 'email')[] }

/** Leads in this workspace sharing a normalised phone or email. Never looks at other workspaces. */
export async function findDuplicates(db: Db, ws: string, phoneNorm: string | null, emailNorm: string | null, excludeId?: string): Promise<DuplicateMatch[]> {
  if (!phoneNorm && !emailNorm) return [];
  const { rows } = await db.query(
    `SELECT id, name, stage, phone_norm, email_norm FROM leads
     WHERE workspace_id = $1 AND ($4::uuid IS NULL OR id <> $4)
       AND (($2::text IS NOT NULL AND phone_norm = $2) OR ($3::text IS NOT NULL AND email_norm = $3))`,
    [ws, phoneNorm, emailNorm, excludeId ?? null]);
  return rows.map((r) => ({
    id: r.id as string, name: r.name as string, stage: r.stage as string,
    matchedOn: [...(phoneNorm && r.phone_norm === phoneNorm ? ['phone' as const] : []), ...(emailNorm && r.email_norm === emailNorm ? ['email' as const] : [])],
  }));
}

function duplicateError(matches: DuplicateMatch[]) {
  const first = matches[0]!;
  const on = first.matchedOn.join(' and ');
  return conflict(`A lead with the same ${on} already exists: "${first.name}"`, { duplicates: matches }, 'duplicate_lead');
}

// ---- mappers ---------------------------------------------------------------

interface LeadRow {
  id: string; name: string; phone: string | null; phone_norm: string | null; email: string | null; email_norm: string | null; source: string; source_detail: string | null;
  consent_status: string; consent_note: string | null; consent_updated_at: string | null; stage: string; lost_reason: string | null;
  stage_changed_at: string; assigned_to: string | null; assigned_name?: string | null; product_interest_id: string | null; product_interest_name?: string | null;
  created_at: string; updated_at: string;
  open_tasks?: number; next_due?: string | null; conversation_count?: number;
}
const mapLead = (r: LeadRow) => ({
  id: r.id, name: r.name, phone: r.phone, phoneNormalized: r.phone_norm, email: r.email, source: r.source, sourceDetail: r.source_detail,
  consentStatus: r.consent_status, consentNote: r.consent_note, consentUpdatedAt: r.consent_updated_at, stage: r.stage as PipelineStage, lostReason: r.lost_reason,
  stageChangedAt: r.stage_changed_at, assignedTo: r.assigned_to, assignedName: r.assigned_name ?? null,
  productInterestId: r.product_interest_id, productInterestName: r.product_interest_name ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at,
  openTasks: r.open_tasks ?? 0, nextDueAt: r.next_due ?? null, conversationCount: r.conversation_count ?? 0,
});

const LEAD_SELECT = `
  SELECT l.*, u.display_name AS assigned_name, p.name AS product_interest_name,
    (SELECT count(*)::int FROM lead_tasks t WHERE t.workspace_id = l.workspace_id AND t.lead_id = l.id AND t.status = 'open') AS open_tasks,
    (SELECT min(t.due_at) FROM lead_tasks t WHERE t.workspace_id = l.workspace_id AND t.lead_id = l.id AND t.status = 'open' AND t.due_at IS NOT NULL) AS next_due,
    (SELECT count(*)::int FROM conversations c WHERE c.workspace_id = l.workspace_id AND c.lead_id = l.id) AS conversation_count
  FROM leads l
  LEFT JOIN users u ON u.id = l.assigned_to
  LEFT JOIN products p ON p.workspace_id = l.workspace_id AND p.id = l.product_interest_id`;

async function loadLead(db: Db, ws: string, id: string) {
  const { rows } = await db.query<LeadRow>(`${LEAD_SELECT} WHERE l.workspace_id = $1 AND l.id = $2`, [ws, id]);
  if (!rows[0]) throw notFound('Lead');
  return rows[0];
}

// ---- leads -----------------------------------------------------------------

export async function createLead(db: Db, ws: string, input: LeadInput, actor: Actor, opts: { createdVia?: string } = {}) {
  const { phoneNorm, emailNorm } = norms(input.phone, input.email);
  await assertMember(db, ws, input.assignedTo);
  await assertProduct(db, ws, input.productInterestId);
  const dups = await findDuplicates(db, ws, phoneNorm, emailNorm);
  if (dups.length) throw duplicateError(dups);

  try {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO leads (workspace_id, name, phone, phone_norm, email, email_norm, source, source_detail, consent_status, consent_note,
         consent_updated_at, assigned_to, product_interest_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $9 = 'unknown' THEN NULL ELSE now() END, $11,$12,$13) RETURNING id`,
      [ws, input.name, (input.phone ?? '').trim() || null, phoneNorm, (input.email ?? '').trim() || null, emailNorm, input.source,
       input.sourceDetail ?? null, input.consentStatus, input.consentNote ?? null, input.assignedTo ?? null, input.productInterestId ?? null, actor.userId ?? null]);
    const id = rows[0]!.id;
    await audit(db, { workspaceId: ws, actor, action: 'lead.created', entityType: 'lead', entityId: id,
      metadata: { source: input.source, consent: input.consentStatus, via: opts.createdVia ?? 'form' } });
    return mapLead(await loadLead(db, ws, id));
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      // Lost a race with a concurrent request: report it as the same duplicate error.
      const again = await findDuplicates(db, ws, phoneNorm, emailNorm);
      if (again.length) throw duplicateError(again);
    }
    throw e;
  }
}

export interface LeadFilters { stage?: string; source?: string; assignee?: string; q?: string }

export async function listLeads(db: Db, ws: string, f: LeadFilters, currentUserId: string) {
  const where = ['l.workspace_id = $1'];
  const params: unknown[] = [ws];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.stage) add('l.stage = ?', f.stage);
  if (f.source) add('l.source = ?', f.source);
  if (f.assignee === 'unassigned') where.push('l.assigned_to IS NULL');
  else if (f.assignee === 'me') add('l.assigned_to = ?', currentUserId);
  else if (f.assignee) add('l.assigned_to = ?', f.assignee);
  if (f.q) {
    params.push(`%${f.q.replace(/[%_\\]/g, '\\$&')}%`);
    const i = params.length;
    where.push(`(l.name ILIKE $${i} OR l.phone ILIKE $${i} OR l.email ILIKE $${i})`);
  }
  const sql = `${LEAD_SELECT} WHERE ${where.join(' AND ')} ORDER BY l.created_at DESC LIMIT 200`;
  const { rows } = await db.query<LeadRow>(sql, params);
  return rows.map(mapLead);
}

export async function getLeadDetail(db: Db, ws: string, id: string) {
  const lead = mapLead(await loadLead(db, ws, id));
  const [notes, tasks, convs] = await Promise.all([
    db.query(`SELECT n.id, n.body, n.created_at, u.display_name AS author FROM lead_notes n LEFT JOIN users u ON u.id = n.author_user_id
              WHERE n.workspace_id = $1 AND n.lead_id = $2 ORDER BY n.created_at DESC`, [ws, id]),
    listTasksFor(db, ws, { leadId: id }),
    db.query(`SELECT id, channel, status, handler, last_message_at FROM conversations WHERE workspace_id = $1 AND lead_id = $2 ORDER BY last_message_at DESC`, [ws, id]),
  ]);
  return {
    lead,
    notes: notes.rows.map((r) => ({ id: r.id as string, body: r.body as string, createdAt: r.created_at as string, author: r.author as string | null })),
    tasks,
    conversations: convs.rows.map((r) => ({ id: r.id as string, channel: r.channel as string, status: r.status as string, handler: r.handler as string, lastMessageAt: r.last_message_at as string })),
  };
}

export async function updateLead(db: Db, ws: string, id: string, patch: LeadPatch, actor: Actor) {
  const current = await loadLead(db, ws, id);
  await assertProduct(db, ws, patch.productInterestId);

  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (col: string, v: unknown) => { values.push(v); sets.push(`${col} = $${values.length + 2}`); };

  let phoneNorm = current.phone_norm;
  let emailNorm = current.email_norm;
  if (patch.phone !== undefined) { const n = norms(patch.phone, null); phoneNorm = n.phoneNorm; set('phone', (patch.phone ?? '').trim() || null); set('phone_norm', phoneNorm); }
  if (patch.email !== undefined) { const n = norms(null, patch.email); emailNorm = n.emailNorm; set('email', (patch.email ?? '').trim() || null); set('email_norm', emailNorm); }
  if (!phoneNorm && !emailNorm) throw badRequest('A lead needs a phone number or an email address');
  if (patch.phone !== undefined || patch.email !== undefined) {
    const dups = await findDuplicates(db, ws, phoneNorm, emailNorm, id);
    if (dups.length) throw duplicateError(dups);
  }
  if (patch.name !== undefined) set('name', patch.name);
  if (patch.source !== undefined) set('source', patch.source);
  if (patch.sourceDetail !== undefined) set('source_detail', patch.sourceDetail);
  if (patch.consentNote !== undefined) set('consent_note', patch.consentNote);
  if (patch.productInterestId !== undefined) set('product_interest_id', patch.productInterestId);
  const consentChanged = patch.consentStatus !== undefined && patch.consentStatus !== current.consent_status;
  if (patch.consentStatus !== undefined) set('consent_status', patch.consentStatus);

  try {
    await db.query(
      `UPDATE leads SET ${sets.join(', ')}${consentChanged ? ', consent_updated_at = now()' : ''}, updated_at = now()
       WHERE workspace_id = $1 AND id = $2`, [ws, id, ...values]);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      const again = await findDuplicates(db, ws, phoneNorm, emailNorm, id);
      if (again.length) throw duplicateError(again);
    }
    throw e;
  }
  await audit(db, { workspaceId: ws, actor, action: 'lead.updated', entityType: 'lead', entityId: id, metadata: { fields: Object.keys(patch) } });
  if (consentChanged) {
    await audit(db, { workspaceId: ws, actor, action: 'lead.consent_changed', entityType: 'lead', entityId: id,
      metadata: { from: current.consent_status, to: patch.consentStatus } });
  }
  return mapLead(await loadLead(db, ws, id));
}

export async function changeStage(db: Db, ws: string, id: string, stage: PipelineStage, lostReason: string | undefined, actor: Actor) {
  const current = await loadLead(db, ws, id);
  if (current.stage === stage && stage !== 'lost') return mapLead(current);
  await db.query(
    `UPDATE leads SET stage = $3, lost_reason = $4, stage_changed_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`,
    [ws, id, stage, stage === 'lost' ? lostReason ?? null : null]);
  await audit(db, { workspaceId: ws, actor, action: 'lead.stage_changed', entityType: 'lead', entityId: id,
    metadata: { from: current.stage, to: stage, ...(stage === 'lost' ? { reason: lostReason } : {}) } });
  return mapLead(await loadLead(db, ws, id));
}

export async function assignLead(db: Db, ws: string, id: string, userId: string | null, actor: Actor) {
  const current = await loadLead(db, ws, id);
  await assertMember(db, ws, userId);
  await db.query('UPDATE leads SET assigned_to = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2', [ws, id, userId]);
  await audit(db, { workspaceId: ws, actor, action: 'lead.assigned', entityType: 'lead', entityId: id, metadata: { from: current.assigned_to, to: userId } });
  return mapLead(await loadLead(db, ws, id));
}

export async function addNote(db: Db, ws: string, leadId: string, body: string, actor: Actor) {
  await loadLead(db, ws, leadId);
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO lead_notes (workspace_id, lead_id, author_user_id, body) VALUES ($1,$2,$3,$4) RETURNING id', [ws, leadId, actor.userId ?? null, body]);
  await audit(db, { workspaceId: ws, actor, action: 'lead.note_added', entityType: 'lead', entityId: leadId, metadata: { noteId: rows[0]!.id } });
  return { id: rows[0]!.id };
}

// ---- tasks and follow-ups ---------------------------------------------------

interface TaskRow {
  id: string; lead_id: string; lead_name: string; title: string; kind: string; due_at: string | null; status: string;
  assigned_to: string | null; assigned_name: string | null; completed_at: string | null; reminder_sent_at: string | null; created_at: string;
}
const mapTask = (r: TaskRow) => ({
  id: r.id, leadId: r.lead_id, leadName: r.lead_name, title: r.title, kind: r.kind, dueAt: r.due_at, status: r.status,
  assignedTo: r.assigned_to, assignedName: r.assigned_name, completedAt: r.completed_at, reminderSentAt: r.reminder_sent_at, createdAt: r.created_at,
  overdue: r.status === 'open' && r.due_at !== null && new Date(r.due_at).getTime() < Date.now(),
});

const TASK_SELECT = `SELECT t.*, l.name AS lead_name, u.display_name AS assigned_name FROM lead_tasks t
  JOIN leads l ON l.workspace_id = t.workspace_id AND l.id = t.lead_id LEFT JOIN users u ON u.id = t.assigned_to`;

export async function listTasksFor(db: Db, ws: string, f: { leadId?: string; status?: 'open' | 'done' | 'all'; assignee?: string; currentUserId?: string }) {
  const where = ['t.workspace_id = $1'];
  const params: unknown[] = [ws];
  if (f.leadId) { params.push(f.leadId); where.push(`t.lead_id = $${params.length}`); }
  if (f.status && f.status !== 'all') { params.push(f.status); where.push(`t.status = $${params.length}`); }
  else if (!f.status && !f.leadId) where.push("t.status = 'open'");
  if (f.assignee === 'me' && f.currentUserId) { params.push(f.currentUserId); where.push(`t.assigned_to = $${params.length}`); }
  const { rows } = await db.query<TaskRow>(`${TASK_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.status DESC, t.due_at ASC NULLS LAST, t.created_at DESC LIMIT 200`, params);
  return rows.map(mapTask);
}

export async function createTask(db: Db, ws: string, leadId: string, input: TaskInput, actor: Actor) {
  const lead = await loadLead(db, ws, leadId);
  const assignee = input.assignedTo === undefined ? lead.assigned_to ?? actor.userId ?? null : input.assignedTo;
  await assertMember(db, ws, assignee);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO lead_tasks (workspace_id, lead_id, title, kind, due_at, assigned_to, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ws, leadId, input.title, input.kind, input.dueAt ?? null, assignee, actor.userId ?? null]);
  await audit(db, { workspaceId: ws, actor, action: input.kind === 'follow_up' ? 'lead.follow_up_scheduled' : 'lead.task_created', entityType: 'lead', entityId: leadId,
    metadata: { taskId: rows[0]!.id, dueAt: input.dueAt ?? null } });
  return { id: rows[0]!.id };
}

export async function patchTask(db: Db, ws: string, taskId: string, patch: z.infer<typeof taskPatch>, actor: Actor) {
  const { rows: cur } = await db.query<{ lead_id: string; kind: string; status: string }>(
    'SELECT lead_id, kind, status FROM lead_tasks WHERE workspace_id = $1 AND id = $2', [ws, taskId]);
  if (!cur[0]) throw notFound('Task');
  await assertMember(db, ws, patch.assignedTo);
  if (patch.dueAt === null && cur[0].kind === 'follow_up') throw badRequest('A follow-up needs a due date and time');

  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (col: string, v: unknown) => { values.push(v); sets.push(`${col} = $${values.length + 2}`); };
  if (patch.title !== undefined) set('title', patch.title);
  if (patch.assignedTo !== undefined) set('assigned_to', patch.assignedTo);
  if (patch.dueAt !== undefined) { set('due_at', patch.dueAt); sets.push('reminder_sent_at = NULL'); } // a new time deserves a new reminder
  if (patch.status !== undefined) {
    set('status', patch.status);
    sets.push(patch.status === 'done' ? 'completed_at = now()' : 'completed_at = NULL');
    if (patch.status === 'open') sets.push('reminder_sent_at = NULL');
  }
  await db.query(`UPDATE lead_tasks SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2`, [ws, taskId, ...values]);
  await audit(db, { workspaceId: ws, actor, action: patch.status ? `lead.task_${patch.status}` : 'lead.task_updated', entityType: 'lead', entityId: cur[0].lead_id,
    metadata: { taskId, fields: Object.keys(patch) } });
  const { rows } = await db.query<TaskRow>(`${TASK_SELECT} WHERE t.workspace_id = $1 AND t.id = $2`, [ws, taskId]);
  return mapTask(rows[0]!);
}

// ---- members, history, notifications ------------------------------------------

export async function listMembers(db: Db, ws: string) {
  const { rows } = await db.query(
    `SELECT u.id, u.display_name, m.role FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND u.is_active ORDER BY u.display_name`, [ws]);
  return rows.map((r) => ({ id: r.id as string, displayName: r.display_name as string, role: r.role as string }));
}

export async function entityHistory(db: Db, ws: string, entityType: string, entityId: string, extraEntityIds: string[] = []) {
  const { rows } = await db.query(
    `SELECT a.id, a.action, a.actor_type, a.metadata, a.created_at, u.display_name AS actor_name
     FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id
     WHERE a.workspace_id = $1 AND a.entity_type = $2 AND a.entity_id = ANY($3::text[]) ORDER BY a.id DESC LIMIT 100`,
    [ws, entityType, [entityId, ...extraEntityIds]]);
  return rows.map((r) => ({
    id: r.id as number, action: r.action as string, actor: (r.actor_name as string | null) ?? (r.actor_type === 'service' ? 'Automation' : 'System'),
    metadata: r.metadata as Record<string, unknown>, createdAt: r.created_at as string,
  }));
}

export async function listNotifications(db: Db, ws: string, userId: string, onlyUnread = false) {
  const { rows } = await db.query(
    `SELECT id, kind, title, body, lead_id, entity_type, entity_id, created_at, read_at FROM notifications
     WHERE workspace_id = $1 AND user_id = $2 ${onlyUnread ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC LIMIT 50`, [ws, userId]);
  return rows.map((r) => ({ id: r.id as string, kind: r.kind as string, title: r.title as string, body: r.body as string | null,
    leadId: r.lead_id as string | null, entityType: r.entity_type as string | null, entityId: r.entity_id as string | null, createdAt: r.created_at as string, readAt: r.read_at as string | null }));
}

export async function markNotificationsRead(db: Db, ws: string, userId: string, id?: string) {
  const { rowCount } = await db.query(
    `UPDATE notifications SET read_at = now() WHERE workspace_id = $1 AND user_id = $2 AND read_at IS NULL AND ($3::uuid IS NULL OR id = $3)`,
    [ws, userId, id ?? null]);
  if (id && rowCount === 0) {
    const exists = await db.query('SELECT 1 FROM notifications WHERE workspace_id = $1 AND user_id = $2 AND id = $3', [ws, userId, id]);
    if (!exists.rows[0]) throw notFound('Notification');
  }
  return { updated: rowCount ?? 0 };
}

export async function leadsSummary(db: Db, ws: string, userId: string) {
  const [stages, due, convs, unread] = await Promise.all([
    db.query<{ stage: string; n: number }>('SELECT stage, count(*)::int AS n FROM leads WHERE workspace_id = $1 GROUP BY stage', [ws]),
    db.query<{ overdue: number; today: number }>(
      `SELECT count(*) FILTER (WHERE due_at < now())::int AS overdue,
              count(*) FILTER (WHERE due_at >= now() AND due_at < now() + interval '24 hours')::int AS today
       FROM lead_tasks WHERE workspace_id = $1 AND status = 'open' AND due_at IS NOT NULL`, [ws]),
    db.query<{ open: number; needs_human: number }>(
      `SELECT count(*) FILTER (WHERE status <> 'closed')::int AS open, count(*) FILTER (WHERE status = 'needs_human')::int AS needs_human
       FROM conversations WHERE workspace_id = $1`, [ws]),
    db.query<{ n: number }>('SELECT count(*)::int AS n FROM notifications WHERE workspace_id = $1 AND user_id = $2 AND read_at IS NULL', [ws, userId]),
  ]);
  return {
    byStage: Object.fromEntries(stages.rows.map((r) => [r.stage, r.n])),
    total: stages.rows.reduce((s, r) => s + r.n, 0),
    followUpsOverdue: due.rows[0]!.overdue,
    followUpsNext24h: due.rows[0]!.today,
    openConversations: convs.rows[0]!.open,
    needsHuman: convs.rows[0]!.needs_human,
    unreadNotifications: unread.rows[0]!.n,
  };
}
