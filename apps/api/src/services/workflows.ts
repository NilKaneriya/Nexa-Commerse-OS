import { createHmac, timingSafeEqual } from 'node:crypto';
import { assumptionsInput } from '@nexa/shared';
import { WORKFLOW_WEBHOOKS, type WorkflowEngine } from '../adapters/workflowEngine.js';
import type { Db } from '../db/pool.js';
import { HttpError, notFound, unauthorized } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { rescoreAll } from './products.js';

export const WORKFLOW_CATALOGUE = [
  {
    key: 'product-rescore',
    name: 'Product score refresh',
    description: 'Recomputes explainable scores for every product that has a supplier quote and stores a snapshot.',
    trigger: 'Manual from the dashboard, and automatically every day at 06:00 Asia/Dubai',
    manual: true,
  },
  {
    key: 'follow-up-reminders',
    name: 'Follow-up reminders',
    description: 'Finds follow-ups that are due and creates an in-app reminder for the person responsible. Each follow-up is reminded once.',
    trigger: 'Automatically every 15 minutes (only starts a run when something is due)',
    manual: false,
  },
  {
    key: 'campaign-metrics',
    name: 'Simulated campaign metrics',
    description: 'Refreshes the SIMULATED daily metrics of active campaigns, enforces the spend cap and raises budget alerts. These numbers are not Meta account data.',
    trigger: 'Automatically every hour (only starts a run when a campaign is active)',
    manual: false,
  },
  {
    key: 'ops-alerts',
    name: 'Operations alerts',
    description: 'Finds low stock, delayed shipments, orders waiting too long, unresolved complaints and returns waiting for a decision, and tells owners and admins once per problem.',
    trigger: 'Automatically every 30 minutes (only starts a run when something new needs announcing)',
    manual: false,
  },
  {
    key: 'ops-daily-summary',
    name: 'Daily operations summary',
    description: 'Stores a once-a-day summary of orders, stock, fulfilment, returns and complaints and notifies owners and admins.',
    trigger: 'Automatically every day at 18:00 Asia/Dubai (retried hourly until 22:00 if it failed)',
    manual: false,
  },
] as const;

export const SCHEDULE_DESCRIPTION = 'Daily at 06:00 (Asia/Dubai) by the n8n schedule';

const STALE_AFTER_MINUTES = 5;

export function signRunToken(secret: string, runId: string, workspaceId: string): string {
  return createHmac('sha256', secret).update(`${runId}.${workspaceId}`).digest('hex');
}

export function verifyRunToken(secret: string, runId: string, workspaceId: string, token: string | undefined): void {
  const expected = Buffer.from(signRunToken(secret, runId, workspaceId));
  const got = Buffer.from(token ?? '');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw unauthorized('Invalid run token');
}

export interface RunRow {
  id: string; workspace_id: string; workflow_key: string; status: string; idempotency_key: string;
  triggered_by: string; result: unknown; error: string | null; attempts: number; started_at: string; finished_at: string | null;
}
export const mapRun = (r: RunRow) => ({
  id: r.id, workflowKey: r.workflow_key, status: r.status, idempotencyKey: r.idempotency_key, triggeredBy: r.triggered_by,
  result: r.result, error: r.error, attempts: r.attempts, startedAt: r.started_at, finishedAt: r.finished_at,
});

export async function listRuns(db: Db, ws: string, limit = 25) {
  // Runs the engine never reported back on are marked failed so retries become possible.
  await failStale(db, ws);
  const { rows } = await db.query<RunRow>(
    'SELECT * FROM workflow_runs WHERE workspace_id = $1 ORDER BY started_at DESC LIMIT $2', [ws, limit]);
  return rows.map(mapRun);
}

export interface TriggerDeps {
  db: Db;
  engine: WorkflowEngine;
  tokenSecret: string;
  apiBaseUrl: string;
}

/**
 * Idempotent: the same (workspace, workflow, idempotencyKey) returns the existing run.
 * A failed run may be retried with the same key; succeeded/running runs are never re-fired.
 */
/**
 * Creates the run, or finds the existing one for this idempotency key. `execute` is true only when
 * the caller must now start the work: a brand-new run, or a failed run being retried.
 */
export async function claimRun(db: Db, ws: string, key: string, idempotencyKey: string, triggeredBy: string): Promise<{ run: RunRow; execute: boolean; reused: boolean }> {
  const inserted = await db.query<RunRow>(
    `INSERT INTO workflow_runs (workspace_id, workflow_key, status, idempotency_key, triggered_by)
     VALUES ($1,$2,'running',$3,$4) ON CONFLICT (workspace_id, workflow_key, idempotency_key) DO NOTHING RETURNING *`,
    [ws, key, idempotencyKey, triggeredBy]);
  if (inserted.rows[0]) return { run: inserted.rows[0], execute: true, reused: false };

  const existing = await db.query<RunRow>(
    'SELECT * FROM workflow_runs WHERE workspace_id = $1 AND workflow_key = $2 AND idempotency_key = $3', [ws, key, idempotencyKey]);
  const run = existing.rows[0]!;
  if (run.status !== 'failed') return { run, execute: false, reused: true };
  const retried = await db.query<RunRow>(
    `UPDATE workflow_runs SET status = 'running', error = NULL, finished_at = NULL, started_at = now(), attempts = attempts + 1
     WHERE id = $1 AND status = 'failed' RETURNING *`, [run.id]);
  // No row back means another request won the retry race.
  return retried.rows[0] ? { run: retried.rows[0], execute: true, reused: true } : { run, execute: false, reused: true };
}

export const failStale = (db: Db, ws?: string) =>
  db.query(
    `UPDATE workflow_runs SET status = 'failed', error = 'No response from workflow engine', finished_at = now()
     WHERE ($1::uuid IS NULL OR workspace_id = $1) AND status IN ('queued','running')
       AND started_at < now() - ($2 || ' minutes')::interval`, [ws ?? null, String(STALE_AFTER_MINUTES)]);

export const dubaiDate = (d = new Date()): string => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });

export interface ScheduledRun { workspaceId: string; runId: string; runToken: string; apiBaseUrl: string }

/**
 * Called once per schedule tick by n8n. Opens one run per workspace for today's date (Asia/Dubai) and returns
 * only the runs that still need executing, so a repeated tick or an n8n retry never double-scores.
 * Failed runs from earlier ticks the same day are retried.
 */
export async function startScheduledRescore(deps: Pick<TriggerDeps, 'db' | 'tokenSecret' | 'apiBaseUrl'>, now = new Date()) {
  const { db } = deps;
  await failStale(db);
  const key = `scheduled-${dubaiDate(now)}`;
  const { rows } = await db.query<{ id: string }>('SELECT id FROM workspaces ORDER BY created_at');
  const runs: ScheduledRun[] = [];
  const alreadyDone: { workspaceId: string; status: string }[] = [];
  for (const { id: ws } of rows) {
    const claimed = await claimRun(db, ws, 'product-rescore', key, 'schedule');
    if (claimed.execute) {
      runs.push({ workspaceId: ws, runId: claimed.run.id, apiBaseUrl: deps.apiBaseUrl, runToken: signRunToken(deps.tokenSecret, claimed.run.id, ws) });
      await audit(db, { workspaceId: ws, actor: { type: 'service' }, action: 'workflow.scheduled', entityType: 'workflow_run', entityId: claimed.run.id, metadata: { key, attempt: claimed.run.attempts } });
    } else {
      alreadyDone.push({ workspaceId: ws, status: claimed.run.status });
    }
  }
  return { date: dubaiDate(now), runs, alreadyDone };
}

export async function triggerWorkflow(deps: TriggerDeps, ws: string, key: string, idempotencyKey: string, actor: Actor) {
  if (!(key in WORKFLOW_WEBHOOKS)) throw notFound('Workflow');
  const { db } = deps;

  const claimed = await claimRun(db, ws, key, idempotencyKey, actor.type === 'user' ? `user:${actor.userId}` : actor.type);
  if (!claimed.execute) return { run: mapRun(claimed.run), reused: true };
  const run = claimed.run;
  const reused = claimed.reused;

  try {
    await deps.engine.trigger(key, {
      runId: run.id, workspaceId: ws, apiBaseUrl: deps.apiBaseUrl,
      runToken: signRunToken(deps.tokenSecret, run.id, ws),
    });
    await audit(db, { workspaceId: ws, actor, action: 'workflow.triggered', entityType: 'workflow_run', entityId: run.id, metadata: { key, attempt: run.attempts } });
    return { run: mapRun(run), reused };
  } catch (e) {
    const message = `Could not reach ${deps.engine.name}: ${(e as Error).message}`;
    const failed = await db.query<RunRow>(
      `UPDATE workflow_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 RETURNING *`, [run.id, message]);
    await audit(db, { workspaceId: ws, actor, action: 'workflow.trigger_failed', entityType: 'workflow_run', entityId: run.id, metadata: { key } });
    return { run: mapRun(failed.rows[0]!), reused };
  }
}

export async function loadRun(db: Db, runId: string): Promise<RunRow> {
  const { rows } = await db.query<RunRow>('SELECT * FROM workflow_runs WHERE id = $1', [runId]);
  if (!rows[0]) throw notFound('Run');
  return rows[0];
}

/** Callback from the workflow engine. Safe to call repeatedly: a finished run returns its stored result. */
export async function completeRescoreRun(
  db: Db, tokenSecret: string, runId: string, token: string | undefined, log?: (msg: string, err?: unknown) => void,
) {
  const run = await loadRun(db, runId);
  verifyRunToken(tokenSecret, run.id, run.workspace_id, token);
  if (run.workflow_key !== 'product-rescore') throw new HttpError(400, 'Run is not a product-rescore run', 'wrong_workflow');
  if (run.status === 'succeeded') return mapRun(run);
  if (run.status !== 'running') throw new HttpError(409, `Run is ${run.status}`, 'conflict');

  const actor: Actor = { type: 'service' };
  let result;
  try {
    result = await rescoreAll(db, run.workspace_id, assumptionsInput.parse({}), actor,
      (productId, err) => log?.(`rescore failed for product ${productId}`, err));
  } catch (err) {
    // Infrastructure failure (for example the database dropped). Record it, then let the caller see a 500.
    log?.('rescore aborted', err);
    await db.query(
      `UPDATE workflow_runs SET status = 'failed', error = 'Scoring aborted unexpectedly', finished_at = now() WHERE id = $1 AND status = 'running'`, [run.id]).catch(() => {});
    throw new HttpError(500, 'Scoring aborted unexpectedly', 'scoring_aborted');
  }

  const detail = { scored: result.scored.length, skipped: result.skipped, errors: result.errors };
  // Any product that errored makes the run "failed" so it is visible and retryable; the other products keep their new scores.
  const failed = result.errors.length > 0;
  const { rows } = await db.query<RunRow>(
    `UPDATE workflow_runs SET status = $2, result = $3, error = $4, finished_at = now() WHERE id = $1 AND status = 'running' RETURNING *`,
    [run.id, failed ? 'failed' : 'succeeded', JSON.stringify(detail), failed ? `${result.errors.length} product(s) could not be scored` : null]);
  await audit(db, { workspaceId: run.workspace_id, actor, action: failed ? 'workflow.failed' : 'workflow.succeeded', entityType: 'workflow_run', entityId: run.id });
  return mapRun(rows[0] ?? run);
}

export async function failRun(db: Db, tokenSecret: string, runId: string, token: string | undefined, message: string) {
  const run = await loadRun(db, runId);
  verifyRunToken(tokenSecret, run.id, run.workspace_id, token);
  const { rows } = await db.query<RunRow>(
    `UPDATE workflow_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status = 'running' RETURNING *`,
    [run.id, message.slice(0, 500)]);
  if (rows[0]) await audit(db, { workspaceId: run.workspace_id, actor: { type: 'service' }, action: 'workflow.failed', entityType: 'workflow_run', entityId: run.id });
  return mapRun(rows[0] ?? run);
}
