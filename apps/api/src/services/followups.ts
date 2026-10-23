import type { Db } from '../db/pool.js';
import { withTx } from '../db/pool.js';
import { HttpError } from '../errors.js';
import { audit, type Actor } from './audit.js';
import {
  claimRun, failStale, loadRun, mapRun, signRunToken, verifyRunToken, type RunRow, type ScheduledRun, type TriggerDeps,
} from './workflows.js';

export const FOLLOW_UP_KEY = 'follow-up-reminders';
const BATCH_LIMIT = 200;

/** UAE has no daylight saving, so Dubai time is always UTC+4. Buckets keep one run per 15 minutes per workspace. */
export function followUpBucket(now: Date, minutes = 15): string {
  const dubai = new Date(now.getTime() + 4 * 3_600_000);
  const floored = Math.floor(dubai.getUTCMinutes() / minutes) * minutes;
  return `${dubai.toISOString().slice(0, 13)}:${String(floored).padStart(2, '0')}`;
}

/** Open tasks that are due, not yet reminded, and belong to leads that are still being worked. */
const DUE_SQL = `
  FROM lead_tasks t JOIN leads l ON l.workspace_id = t.workspace_id AND l.id = t.lead_id
  WHERE t.status = 'open' AND t.due_at IS NOT NULL AND t.due_at <= $NOW AND t.reminder_sent_at IS NULL AND l.stage NOT IN ('won','lost')`;

/**
 * Called every 15 minutes by n8n. Opens a run only for workspaces that actually have something due, so quiet
 * workspaces produce no run history noise. The run key is a 15-minute bucket, so a repeated or retried tick is idempotent.
 */
export async function startFollowUpReminders(deps: Pick<TriggerDeps, 'db' | 'tokenSecret' | 'apiBaseUrl'>, now = new Date()) {
  const { db } = deps;
  await failStale(db);
  const { rows } = await db.query<{ workspace_id: string }>(
    `SELECT DISTINCT t.workspace_id ${DUE_SQL.replace('$NOW', '$1::timestamptz')} ORDER BY 1`, [now.toISOString()]);
  const key = `followups-${followUpBucket(now)}`;
  const runs: ScheduledRun[] = [];
  const alreadyDone: { workspaceId: string; status: string }[] = [];
  for (const { workspace_id: ws } of rows) {
    const claimed = await claimRun(db, ws, FOLLOW_UP_KEY, key, 'schedule');
    if (claimed.execute) {
      runs.push({ workspaceId: ws, runId: claimed.run.id, apiBaseUrl: deps.apiBaseUrl, runToken: signRunToken(deps.tokenSecret, claimed.run.id, ws) });
    } else {
      alreadyDone.push({ workspaceId: ws, status: claimed.run.status });
    }
  }
  return { bucket: key, runs, alreadyDone };
}

export interface ReminderResult {
  reminded: number;
  notifications: number;
  errors: { taskId: string; reason: string }[];
}

const dueText = (d: Date) => d.toLocaleString('en-GB', { timeZone: 'Asia/Dubai', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * Creates one in-app notification per recipient per due task. Each task is handled in its own transaction:
 * the notification(s) and reminder_sent_at are written together, so a failure leaves the task un-reminded and the next
 * run picks it up again, and a retry can never create a second reminder for the same task and due time (unique dedupe key).
 */
export async function sendFollowUpReminders(db: Db, ws: string, now: Date, onError?: (taskId: string, err: unknown) => void): Promise<ReminderResult> {
  const due = await db.query<{ id: string; title: string; due_at: Date; assigned_to: string | null; lead_id: string; lead_name: string }>(
    `SELECT t.id, t.title, t.due_at, t.assigned_to, t.lead_id, l.name AS lead_name ${DUE_SQL.replace('$NOW', '$2::timestamptz')} AND t.workspace_id = $1
     ORDER BY t.due_at LIMIT ${BATCH_LIMIT}`, [ws, now.toISOString()]);
  const out: ReminderResult = { reminded: 0, notifications: 0, errors: [] };

  for (const task of due.rows) {
    try {
      const made = await withTx(db, async (client) => {
        // The assignee if they are still an active member; otherwise everyone who can manage the workspace.
        let recipients = (await client.query<{ user_id: string }>(
          `SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.user_id = $2 AND u.is_active`,
          [ws, task.assigned_to])).rows.map((r) => r.user_id);
        if (recipients.length === 0) {
          recipients = (await client.query<{ user_id: string }>(
            `SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.role IN ('owner','admin') AND u.is_active`, [ws])).rows.map((r) => r.user_id);
        }
        let count = 0;
        for (const userId of recipients) {
          const res = await client.query(
            `INSERT INTO notifications (workspace_id, user_id, kind, title, body, lead_id, task_id, dedupe_key) VALUES ($1,$2,'follow_up_due',$3,$4,$5,$6,$7)
             ON CONFLICT (user_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
            [ws, userId, `Follow-up due: ${task.title}`, `Lead: ${task.lead_name}. Due ${dueText(task.due_at)} (Dubai time).`, task.lead_id, task.id,
             `task:${task.id}:${task.due_at.toISOString()}`]);
          count += res.rowCount ?? 0;
        }
        await client.query('UPDATE lead_tasks SET reminder_sent_at = now() WHERE workspace_id = $1 AND id = $2 AND reminder_sent_at IS NULL', [ws, task.id]);
        await audit(client, { workspaceId: ws, actor: { type: 'service' }, action: 'lead.follow_up_reminded', entityType: 'lead', entityId: task.lead_id,
          metadata: { taskId: task.id, recipients: recipients.length } });
        return count;
      });
      out.reminded += 1;
      out.notifications += made;
    } catch (err) {
      onError?.(task.id, err);
      out.errors.push({ taskId: task.id, reason: 'Could not create the reminder' });
    }
  }
  return out;
}

/** Callback from n8n for one run. Idempotent: a finished run returns its stored result. */
export async function completeFollowUpRun(
  db: Db, tokenSecret: string, runId: string, token: string | undefined, log?: (msg: string, err?: unknown) => void, now = new Date(),
) {
  const run: RunRow = await loadRun(db, runId);
  verifyRunToken(tokenSecret, run.id, run.workspace_id, token);
  if (run.workflow_key !== FOLLOW_UP_KEY) throw new HttpError(400, 'Run is not a follow-up reminder run', 'wrong_workflow');
  if (run.status === 'succeeded') return mapRun(run);
  if (run.status !== 'running') throw new HttpError(409, `Run is ${run.status}`, 'conflict');

  const actor: Actor = { type: 'service' };
  let result: ReminderResult;
  try {
    result = await sendFollowUpReminders(db, run.workspace_id, now, (taskId, err) => log?.(`reminder failed for task ${taskId}`, err));
  } catch (err) {
    log?.('reminders aborted', err);
    await db.query(`UPDATE workflow_runs SET status = 'failed', error = 'Reminders aborted unexpectedly', finished_at = now() WHERE id = $1 AND status = 'running'`, [run.id]).catch(() => {});
    throw new HttpError(500, 'Reminders aborted unexpectedly', 'reminders_aborted');
  }
  const failed = result.errors.length > 0;
  const { rows } = await db.query<RunRow>(
    `UPDATE workflow_runs SET status = $2, result = $3, error = $4, finished_at = now() WHERE id = $1 AND status = 'running' RETURNING *`,
    [run.id, failed ? 'failed' : 'succeeded', JSON.stringify(result), failed ? `${result.errors.length} reminder(s) could not be created` : null]);
  await audit(db, { workspaceId: run.workspace_id, actor, action: failed ? 'workflow.failed' : 'workflow.succeeded', entityType: 'workflow_run', entityId: run.id });
  return mapRun(rows[0] ?? run);
}
