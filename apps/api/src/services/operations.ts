import { ORDER_STATUSES } from '@nexa/shared';
import type pg from 'pg';
import { withTx, type Db } from '../db/pool.js';
import { HttpError } from '../errors.js';
import { audit } from './audit.js';
import { DELAYED_AFTER_DAYS } from './orders.js';
import { claimRun, dubaiDate, failStale, loadRun, mapRun, signRunToken, verifyRunToken, type RunRow, type ScheduledRun, type TriggerDeps } from './workflows.js';

export const OPS_ALERTS_KEY = 'ops-alerts';
export const DAILY_SUMMARY_KEY = 'ops-daily-summary';

/** How long something may wait before it counts as stuck. Shown on the dashboard so the rules are not hidden. */
export const THRESHOLDS = { confirmedHours: 24, processingHours: 48, readyToShipHours: 48, complaintHours: 48, returnHours: 24, delayedDays: DELAYED_AFTER_DAYS } as const;

const dubaiClock = (now: Date) => new Date(now.getTime() + 4 * 3_600_000);
/** A new bucket every 30 minutes. One run per workspace per bucket, so a repeated tick is harmless. */
export const alertsBucket = (now: Date): string => { const d = dubaiClock(now).toISOString(); return `${d.slice(0, 13)}:${Number(d.slice(14, 16)) < 30 ? '00' : '30'}`; };

type Db2 = Db | pg.PoolClient;
const iso = (d: Date) => d.toISOString();

// ---- what needs attention -----------------------------------------------------------------------------------------------------

export interface Candidate {
  kind: 'low_stock' | 'delayed_shipment' | 'shipment_exception' | 'order_awaiting_action' | 'complaint_unresolved' | 'return_pending';
  key: string; title: string; body: string; entityType: 'product' | 'order' | 'complaint' | 'return'; entityId: string;
  /** For low stock: the flag that stops the same shortage being announced again until it is restocked. */
  claim?: { productId: string };
}

const NOT_ALERTED = (key: string) => `NOT EXISTS (SELECT 1 FROM notifications n WHERE n.workspace_id = $1 AND n.dedupe_key = ${key})`;

/** Everything alert-worthy that has not been announced yet. Pure reads. */
export async function findCandidates(db: Db2, ws: string, now: Date): Promise<Candidate[]> {
  const nowIso = iso(now);
  const today = dubaiDate(now);
  const out: Candidate[] = [];

  const low = await db.query(
    `SELECT i.product_id, p.name, p.sku, i.on_hand - i.reserved AS available, i.reorder_level FROM inventory_items i
     JOIN products p ON p.workspace_id = i.workspace_id AND p.id = i.product_id
     WHERE i.workspace_id = $1 AND p.archived_at IS NULL AND i.on_hand - i.reserved <= i.reorder_level AND i.low_stock_alerted_at IS NULL ORDER BY p.name`, [ws]);
  for (const r of low.rows) {
    out.push({ kind: 'low_stock', key: `low:${r.product_id}:${now.getTime()}`, entityType: 'product', entityId: r.product_id, claim: { productId: r.product_id },
      title: r.available <= 0 ? `Out of stock: ${r.name}` : `Low stock: ${r.name}`,
      body: `${r.sku}: ${r.available} available (reorder level ${r.reorder_level}). Restock to avoid missed orders.` });
  }

  const delayed = await db.query(
    `SELECT s.id, o.id AS order_id, o.order_number, s.expected_delivery_date FROM shipments s JOIN orders o ON o.workspace_id = s.workspace_id AND o.id = s.order_id
     WHERE s.workspace_id = $1 AND s.status IN ('in_transit','out_for_delivery')
       AND (s.expected_delivery_date < $2::date OR s.shipped_at < $3::timestamptz - make_interval(days => $4)) AND ${NOT_ALERTED(`'delayed:' || s.id`)}`,
    [ws, today, nowIso, THRESHOLDS.delayedDays]);
  for (const r of delayed.rows) {
    out.push({ kind: 'delayed_shipment', key: `delayed:${r.id}`, entityType: 'order', entityId: r.order_id, title: `Delayed shipment: ${r.order_number}`,
      body: r.expected_delivery_date ? `Expected by ${r.expected_delivery_date} and not delivered yet.` : `In transit for more than ${THRESHOLDS.delayedDays} days.` });
  }

  const exceptions = await db.query(
    `SELECT s.id, s.exception_kind, s.exception_note, s.exception_at, o.id AS order_id, o.order_number FROM shipments s JOIN orders o ON o.workspace_id = s.workspace_id AND o.id = s.order_id
     WHERE s.workspace_id = $1 AND s.status = 'exception' AND s.exception_resolved_at IS NULL AND ${NOT_ALERTED(`'exception:' || s.id || ':' || floor(extract(epoch from s.exception_at))::bigint`)}`, [ws]);
  for (const r of exceptions.rows) {
    out.push({ kind: 'shipment_exception', key: `exception:${r.id}:${Math.floor(new Date(r.exception_at).getTime() / 1000)}`, entityType: 'order', entityId: r.order_id,
      title: `Delivery exception: ${r.order_number}`, body: `${String(r.exception_kind).replace(/_/g, ' ')}: ${r.exception_note ?? ''}` });
  }

  const awaiting = await db.query(
    `SELECT o.id, o.order_number, o.status FROM orders o WHERE o.workspace_id = $1 AND (
        (o.status = 'confirmed' AND o.confirmed_at < $2::timestamptz - make_interval(hours => $3))
     OR (o.status = 'processing' AND o.updated_at < $2::timestamptz - make_interval(hours => $4))
     OR (o.status = 'ready_to_ship' AND o.updated_at < $2::timestamptz - make_interval(hours => $5)))
     AND ${NOT_ALERTED(`'awaiting:' || o.id || ':' || o.status`)}`,
    [ws, nowIso, THRESHOLDS.confirmedHours, THRESHOLDS.processingHours, THRESHOLDS.readyToShipHours]);
  for (const r of awaiting.rows) {
    out.push({ kind: 'order_awaiting_action', key: `awaiting:${r.id}:${r.status}`, entityType: 'order', entityId: r.id, title: `Order waiting: ${r.order_number}`,
      body: `Still ${String(r.status).replace(/_/g, ' ')} after the usual time. Move it forward or cancel it.` });
  }

  const complaints = await db.query(
    `SELECT c.id, c.subject, c.severity FROM complaints c WHERE c.workspace_id = $1 AND c.status IN ('open','investigating') AND c.created_at < $2::timestamptz - make_interval(hours => $3)
       AND ${NOT_ALERTED(`'complaint:' || c.id`)}`, [ws, nowIso, THRESHOLDS.complaintHours]);
  for (const r of complaints.rows) {
    out.push({ kind: 'complaint_unresolved', key: `complaint:${r.id}`, entityType: 'complaint', entityId: r.id, title: `Unresolved complaint: ${r.subject}`, body: `Open for more than ${THRESHOLDS.complaintHours} hours (${r.severity} severity).` });
  }

  const returns = await db.query(
    `SELECT r.id, o.order_number FROM returns r JOIN orders o ON o.workspace_id = r.workspace_id AND o.id = r.order_id
     WHERE r.workspace_id = $1 AND r.status = 'requested' AND r.requested_at < $2::timestamptz - make_interval(hours => $3) AND ${NOT_ALERTED(`'return:' || r.id`)}`, [ws, nowIso, THRESHOLDS.returnHours]);
  for (const r of returns.rows) {
    out.push({ kind: 'return_pending', key: `return:${r.id}`, entityType: 'return', entityId: r.id, title: `Return waiting for a decision: ${r.order_number}`, body: `Requested more than ${THRESHOLDS.returnHours} hours ago. Approve or reject it.` });
  }
  return out;
}

async function recipients(db: Db2, ws: string): Promise<string[]> {
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.role IN ('owner','admin') AND u.is_active ORDER BY m.user_id`, [ws]);
  return rows.map((r) => r.user_id);
}

export interface AlertsResult { found: number; notifications: number; byKind: Record<string, number>; errors: { key: string; reason: string }[] }

/**
 * Announces each problem once. Every candidate is handled in its own transaction (so one failure cannot block or
 * duplicate the others), and the (user, kind, dedupe key) unique index means even a repeated or overlapping run cannot
 * create a second notification. A candidate that failed is simply found again on the next run.
 */
export async function runOpsAlerts(db: Db, ws: string, now: Date, onError?: (key: string, err: unknown) => void): Promise<AlertsResult> {
  const candidates = await findCandidates(db, ws, now);
  const people = await recipients(db, ws);
  const out: AlertsResult = { found: candidates.length, notifications: 0, byKind: {}, errors: [] };
  for (const c of candidates) {
    try {
      const made = await withTx(db, async (client) => {
        if (c.claim) {
          const claimed = await client.query(
            `UPDATE inventory_items SET low_stock_alerted_at = $3 WHERE workspace_id = $1 AND product_id = $2 AND low_stock_alerted_at IS NULL RETURNING 1`, [ws, c.claim.productId, iso(now)]);
          if (!claimed.rows[0]) return 0; // someone else announced it first
        }
        let n = 0;
        for (const userId of people) {
          const res = await client.query(
            `INSERT INTO notifications (workspace_id, user_id, kind, title, body, dedupe_key, entity_type, entity_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (user_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`, [ws, userId, c.kind, c.title, c.body, c.key, c.entityType, c.entityId]);
          n += res.rowCount ?? 0;
        }
        return n;
      });
      out.notifications += made;
      if (made > 0) out.byKind[c.kind] = (out.byKind[c.kind] ?? 0) + 1;
    } catch (err) {
      onError?.(c.key, err);
      out.errors.push({ key: c.key, reason: 'Could not create the alert' });
    }
  }
  return out;
}

// ---- summary ---------------------------------------------------------------------------------------------------------------------

const n = (v: unknown) => Number(v ?? 0);

export async function operationsSummary(db: Db, ws: string, now = new Date()) {
  const nowIso = iso(now);
  const today = dubaiDate(now);
  const [statuses, awaiting, today_, inv, ship, ret, comp, modes, attention] = await Promise.all([
    db.query<{ status: string; c: number }>('SELECT status, count(*)::int AS c FROM orders WHERE workspace_id = $1 GROUP BY status', [ws]),
    db.query(
      `SELECT count(*) FILTER (WHERE status = 'confirmed' AND confirmed_at < $2::timestamptz - make_interval(hours => $3))::int AS confirmed,
              count(*) FILTER (WHERE status = 'processing' AND updated_at < $2::timestamptz - make_interval(hours => $4))::int AS processing,
              count(*) FILTER (WHERE status = 'ready_to_ship' AND updated_at < $2::timestamptz - make_interval(hours => $5))::int AS ready
       FROM orders WHERE workspace_id = $1`, [ws, nowIso, THRESHOLDS.confirmedHours, THRESHOLDS.processingHours, THRESHOLDS.readyToShipHours]),
    db.query(
      `SELECT count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Dubai')::date = $2::date AND status <> 'draft')::int AS created_today,
              coalesce(sum(total_aed) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Dubai')::date = $2::date AND status NOT IN ('draft','cancelled')), 0) AS booked_today,
              count(*) FILTER (WHERE (delivered_at AT TIME ZONE 'Asia/Dubai')::date = $2::date)::int AS delivered_today,
              count(*) FILTER (WHERE (cancelled_at AT TIME ZONE 'Asia/Dubai')::date = $2::date)::int AS cancelled_today
       FROM orders WHERE workspace_id = $1`, [ws, today]),
    db.query(
      `SELECT count(*)::int AS tracked, count(*) FILTER (WHERE i.on_hand - i.reserved <= i.reorder_level)::int AS low, count(*) FILTER (WHERE i.on_hand - i.reserved <= 0)::int AS out,
              coalesce(sum(i.on_hand),0)::int AS units, coalesce(sum(i.reserved),0)::int AS reserved,
              (SELECT count(*)::int FROM products p WHERE p.workspace_id = $1 AND p.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM inventory_items x WHERE x.workspace_id = p.workspace_id AND x.product_id = p.id)) AS untracked
       FROM inventory_items i JOIN products p ON p.workspace_id = i.workspace_id AND p.id = i.product_id WHERE i.workspace_id = $1 AND p.archived_at IS NULL`, [ws]),
    db.query(
      `SELECT count(*) FILTER (WHERE s.status = 'packed')::int AS packed,
              count(*) FILTER (WHERE s.status IN ('in_transit','out_for_delivery'))::int AS in_transit,
              count(*) FILTER (WHERE s.status = 'exception' AND s.exception_resolved_at IS NULL)::int AS exceptions,
              count(*) FILTER (WHERE s.status IN ('in_transit','out_for_delivery') AND (s.expected_delivery_date < $2::date OR s.shipped_at < $3::timestamptz - make_interval(days => $4)))::int AS delayed
       FROM shipments s WHERE s.workspace_id = $1`, [ws, today, nowIso, THRESHOLDS.delayedDays]),
    db.query(
      `SELECT count(*) FILTER (WHERE status = 'requested')::int AS requested, count(*) FILTER (WHERE status = 'approved')::int AS approved,
              count(*) FILTER (WHERE status = 'refund_simulated')::int AS simulated, count(*) FILTER (WHERE status = 'completed')::int AS completed,
              count(*) FILTER (WHERE status IN ('requested','approved','refund_simulated'))::int AS open
       FROM returns WHERE workspace_id = $1`, [ws]),
    db.query(
      `SELECT count(*) FILTER (WHERE status IN ('open','investigating'))::int AS open,
              count(*) FILTER (WHERE status IN ('open','investigating') AND created_at < $2::timestamptz - make_interval(hours => $3))::int AS overdue,
              count(*) FILTER (WHERE status IN ('open','investigating') AND severity = 'high')::int AS high
       FROM complaints WHERE workspace_id = $1`, [ws, nowIso, THRESHOLDS.complaintHours]),
    db.query<{ provider: string; mode: string }>(`SELECT provider, mode FROM integration_status WHERE workspace_id = $1 AND provider IN ('shipping','payment','store')`, [ws]),
    findCandidates(db, ws, now),
  ]);

  const byStatus = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0])) as Record<string, number>;
  for (const r of statuses.rows) byStatus[r.status] = r.c;
  const a = awaiting.rows[0]!, t = today_.rows[0]!, i = inv.rows[0]!, s = ship.rows[0]!, r = ret.rows[0]!, c = comp.rows[0]!;
  const mode = (p: string) => (modes.rows.find((m) => m.provider === p)?.mode ?? 'mock');
  return {
    asOf: nowIso, date: today, thresholds: THRESHOLDS,
    orders: {
      byStatus, open: byStatus.confirmed! + byStatus.processing! + byStatus.ready_to_ship! + byStatus.shipped!,
      awaitingAction: n(a.confirmed) + n(a.processing) + n(a.ready), awaitingBreakdown: { confirmed: n(a.confirmed), processing: n(a.processing), readyToShip: n(a.ready) },
      createdToday: n(t.created_today), bookedTodayAed: n(t.booked_today), deliveredToday: n(t.delivered_today), cancelledToday: n(t.cancelled_today),
    },
    inventory: { tracked: n(i.tracked), untracked: n(i.untracked), lowStock: n(i.low), outOfStock: n(i.out), unitsOnHand: n(i.units), unitsReserved: n(i.reserved) },
    fulfilment: { toPack: byStatus.confirmed! + byStatus.processing!, readyToShip: byStatus.ready_to_ship!, inTransit: n(s.in_transit), delayed: n(s.delayed), exceptions: n(s.exceptions) },
    returns: { open: n(r.open), awaitingDecision: n(r.requested), approved: n(r.approved), refundSimulated: n(r.simulated), completed: n(r.completed) },
    complaints: { open: n(c.open), overdue: n(c.overdue), highSeverity: n(c.high) },
    providers: { shipping: mode('shipping'), payment: mode('payment'), store: mode('store') },
    unannounced: attention.length,
  };
}

// ---- scheduled runs -----------------------------------------------------------------------------------------------------------------

type StartDeps = Pick<TriggerDeps, 'db' | 'tokenSecret' | 'apiBaseUrl'>;

/** Opens one run per workspace that has something new to announce. Nothing to announce: no run, no noise. */
export async function startOpsAlerts(deps: StartDeps, now = new Date()) {
  const { db } = deps;
  await failStale(db);
  const key = `ops-alerts-${alertsBucket(now)}`;
  const { rows } = await db.query<{ id: string }>('SELECT id FROM workspaces ORDER BY created_at');
  const runs: ScheduledRun[] = [];
  const alreadyDone: { workspaceId: string; status: string }[] = [];
  for (const { id: ws } of rows) {
    // A failed run in this bucket is retried even if nothing new is found yet: the failure itself must not be forgotten.
    const existing = await db.query<{ status: string }>('SELECT status FROM workflow_runs WHERE workspace_id = $1 AND workflow_key = $2 AND idempotency_key = $3', [ws, OPS_ALERTS_KEY, key]);
    if (!existing.rows[0] && (await findCandidates(db, ws, now)).length === 0) continue;
    const claimed = await claimRun(db, ws, OPS_ALERTS_KEY, key, 'schedule');
    if (claimed.execute) runs.push({ workspaceId: ws, runId: claimed.run.id, apiBaseUrl: deps.apiBaseUrl, runToken: signRunToken(deps.tokenSecret, claimed.run.id, ws) });
    else alreadyDone.push({ workspaceId: ws, status: claimed.run.status });
  }
  return { bucket: key, runs, alreadyDone };
}

export async function startDailySummary(deps: StartDeps, now = new Date()) {
  const { db } = deps;
  await failStale(db);
  const key = `daily-summary-${dubaiDate(now)}`;
  const { rows } = await db.query<{ id: string }>('SELECT id FROM workspaces ORDER BY created_at');
  const runs: ScheduledRun[] = [];
  const alreadyDone: { workspaceId: string; status: string }[] = [];
  for (const { id: ws } of rows) {
    const claimed = await claimRun(db, ws, DAILY_SUMMARY_KEY, key, 'schedule');
    if (claimed.execute) runs.push({ workspaceId: ws, runId: claimed.run.id, apiBaseUrl: deps.apiBaseUrl, runToken: signRunToken(deps.tokenSecret, claimed.run.id, ws) });
    else alreadyDone.push({ workspaceId: ws, status: claimed.run.status });
  }
  return { date: dubaiDate(now), runs, alreadyDone };
}

/** Builds today's summary, stores it (one row per day, replaced on a rerun) and tells owners and admins once. */
export async function generateDailySummary(db: Db, ws: string, now: Date) {
  const summary = await operationsSummary(db, ws, now);
  const payload = { ...summary, generatedBy: 'ops-daily-summary' };
  await db.query(
    `INSERT INTO daily_summaries (workspace_id, summary_date, payload) VALUES ($1,$2,$3) ON CONFLICT (workspace_id, summary_date) DO UPDATE SET payload = EXCLUDED.payload, generated_at = now()`,
    [ws, summary.date, JSON.stringify(payload)]);
  const people = await recipients(db, ws);
  const body = `${summary.orders.createdToday} new orders (AED ${summary.orders.bookedTodayAed.toFixed(2)} booked), ${summary.orders.deliveredToday} delivered. `
    + `${summary.orders.open} open, ${summary.inventory.lowStock} low on stock, ${summary.fulfilment.delayed} delayed, ${summary.complaints.open} open complaints, ${summary.returns.open} open returns.`;
  let notifications = 0;
  for (const userId of people) {
    const res = await db.query(
      `INSERT INTO notifications (workspace_id, user_id, kind, title, body, dedupe_key, entity_type) VALUES ($1,$2,'daily_summary',$3,$4,$5,'summary')
       ON CONFLICT (user_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`, [ws, userId, `Operations summary for ${summary.date}`, body, `summary:${summary.date}`]);
    notifications += res.rowCount ?? 0;
  }
  return { date: summary.date, notifications };
}

export async function latestSummaries(db: Db, ws: string, limit = 7) {
  const { rows } = await db.query(`SELECT summary_date, payload, generated_at FROM daily_summaries WHERE workspace_id = $1 ORDER BY summary_date DESC LIMIT $2`, [ws, limit]);
  return rows.map((r) => ({ date: r.summary_date as string, generatedAt: r.generated_at as string, payload: r.payload as unknown }));
}

/** Shared finish logic for both scheduled callbacks: token check, idempotent for finished runs, failure recorded and visible. */
async function completeRun(
  db: Db, tokenSecret: string, runId: string, token: string | undefined, expectedKey: string, label: string,
  execute: (ws: string) => Promise<{ result: Record<string, unknown>; failures: number }>, log?: (msg: string, err?: unknown) => void,
) {
  const run: RunRow = await loadRun(db, runId);
  verifyRunToken(tokenSecret, run.id, run.workspace_id, token);
  if (run.workflow_key !== expectedKey) throw new HttpError(400, `Run is not a ${expectedKey} run`, 'wrong_workflow');
  if (run.status === 'succeeded') return mapRun(run);
  if (run.status !== 'running') throw new HttpError(409, `Run is ${run.status}`, 'conflict');
  let out: { result: Record<string, unknown>; failures: number };
  try {
    out = await execute(run.workspace_id);
  } catch (err) {
    log?.(`${label} aborted`, err);
    await db.query(`UPDATE workflow_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status = 'running'`, [run.id, `${label} aborted unexpectedly`]).catch(() => {});
    throw new HttpError(500, `${label} aborted unexpectedly`, 'ops_aborted');
  }
  const failed = out.failures > 0;
  const { rows } = await db.query<RunRow>(
    `UPDATE workflow_runs SET status = $2, result = $3, error = $4, finished_at = now() WHERE id = $1 AND status = 'running' RETURNING *`,
    [run.id, failed ? 'failed' : 'succeeded', JSON.stringify(out.result), failed ? `${out.failures} item(s) could not be processed` : null]);
  await audit(db, { workspaceId: run.workspace_id, actor: { type: 'service' }, action: failed ? 'workflow.failed' : 'workflow.succeeded', entityType: 'workflow_run', entityId: run.id });
  return mapRun(rows[0] ?? run);
}

export const completeOpsAlertsRun = (db: Db, secret: string, runId: string, token: string | undefined, log?: (m: string, e?: unknown) => void, now = new Date()) =>
  completeRun(db, secret, runId, token, OPS_ALERTS_KEY, 'Operations alerts', async (ws) => {
    const r = await runOpsAlerts(db, ws, now, (key, err) => log?.(`alert ${key} failed`, err));
    return { result: { ...r }, failures: r.errors.length };
  }, log);

export const completeDailySummaryRun = (db: Db, secret: string, runId: string, token: string | undefined, log?: (m: string, e?: unknown) => void, now = new Date()) =>
  completeRun(db, secret, runId, token, DAILY_SUMMARY_KEY, 'Daily summary', async (ws) => ({ result: { ...(await generateDailySummary(db, ws, now)) }, failures: 0 }), log);
