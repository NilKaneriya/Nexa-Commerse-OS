import { assumptionsInput, simulateDailyMetrics, summarizeMetrics, type DailyMetrics } from '@nexa/shared';
import type { MarketingProviderRegistry } from '../adapters/marketingProvider.js';
import { withTx, type Db } from '../db/pool.js';
import { HttpError, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { getSettings } from './marketing.js';
import { claimRun, dubaiDate, failStale, loadRun, mapRun, signRunToken, verifyRunToken, type RunRow, type ScheduledRun, type TriggerDeps } from './workflows.js';

export const METRICS_KEY = 'campaign-metrics';
const DEFAULTS = assumptionsInput.parse({});
const MAX_BACKFILL_DAYS = 60;

export const SIMULATED_NOTICE = 'SIMULATED. These numbers are generated for demonstration. They are not Meta account data and no money was spent.';

/** Dubai is UTC+4 all year. */
const dubaiClock = (now: Date) => new Date(now.getTime() + 4 * 3_600_000);
export const metricsBucket = (now: Date): string => dubaiClock(now).toISOString().slice(0, 13);
const dayFraction = (now: Date): number => { const d = dubaiClock(now); return (d.getUTCHours() + d.getUTCMinutes() / 60) / 24; };

const addDays = (date: string, n: number): string => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

export interface RefreshResult {
  campaigns: number;
  rows: number;
  alertsCreated: number;
  autoPaused: string[];
  completed: string[];
  errors: { campaignId: string; reason: string }[];
}

export interface MetricsDeps { db: Db; providers: MarketingProviderRegistry }

/** Pure planning of one campaign's day rows with the cap applied, so it can be unit tested. */
export function planDayRows(i: {
  campaignId: string; dates: string[]; today: string; fraction: number; dailyBudgetAed: number; priceAed: number; capAed: number; spentOutsideAed: number;
}): { date: string; m: DailyMetrics }[] {
  let remaining = Math.max(0, i.capAed - i.spentOutsideAed);
  const out: { date: string; m: DailyMetrics }[] = [];
  for (const date of i.dates) {
    let m = simulateDailyMetrics({
      campaignId: i.campaignId, date, dailyBudgetAed: i.dailyBudgetAed, priceAed: i.priceAed, fractionOfDay: date === i.today ? i.fraction : 1,
      assumptions: { cpcAed: DEFAULTS.adCostPerClickAed, conversionRate: DEFAULTS.conversionRate },
    });
    if (m.spendAed > remaining) {
      // The spend cap is a hard ceiling: scale the day down so cumulative spend never exceeds it.
      const k = m.spendAed > 0 ? remaining / m.spendAed : 0;
      m = { spendAed: Math.round(remaining * 100) / 100, impressions: Math.floor(m.impressions * k), clicks: Math.floor(m.clicks * k), conversions: Math.floor(m.conversions * k), revenueAed: Math.round(m.revenueAed * k * 100) / 100 };
    }
    remaining = Math.max(0, remaining - m.spendAed);
    out.push({ date, m });
  }
  return out;
}

async function recipientsFor(client: import('pg').PoolClient, ws: string, createdBy: string | null): Promise<string[]> {
  const { rows } = await client.query<{ user_id: string }>(
    `SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND u.is_active AND (m.role IN ('owner','admin') OR m.user_id = $2)`, [ws, createdBy]);
  return rows.map((r) => r.user_id);
}

async function budgetAlert(client: import('pg').PoolClient, ws: string, c: { id: string; name: string; created_by: string | null }, threshold: number, spent: number, cap: number): Promise<number> {
  let created = 0;
  for (const userId of await recipientsFor(client, ws, c.created_by)) {
    const res = await client.query(
      `INSERT INTO notifications (workspace_id, user_id, kind, title, body, dedupe_key, entity_type, entity_id) VALUES ($1,$2,'budget_threshold',$3,$4,$5,'campaign',$6)
       ON CONFLICT (user_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
      [ws, userId, threshold >= 100 ? `Budget cap reached: ${c.name} (simulated)` : `Budget alert: ${c.name} has used ${threshold}% of its cap (simulated)`,
       `Simulated spend AED ${spent.toFixed(2)} of the AED ${cap.toFixed(2)} cap. This is demo data, not Meta account data.${threshold >= 100 ? ' The campaign was paused.' : ''}`,
       `budget:${c.id}:${threshold}`, c.id]);
    created += res.rowCount ?? 0;
  }
  return created;
}

interface ActiveCampaign {
  id: string; name: string; created_by: string | null; start_date: string; end_date: string; activated_at: string | null; daily_budget_aed: number; total_budget_cap_aed: number;
  external_id: string | null; version: number; price: number;
}

/**
 * Writes simulated metric rows for every ACTIVE campaign of a workspace, raises budget alerts and applies the spend cap.
 * Idempotent: the same moment gives the same numbers, rows only ever grow, and alerts are unique per campaign and threshold.
 * One campaign failing does not stop the others.
 */
export async function refreshCampaignMetrics(deps: MetricsDeps, ws: string, now: Date, onError?: (campaignId: string, err: unknown) => void): Promise<RefreshResult> {
  const { db } = deps;
  const settings = await getSettings(db, ws);
  const today = dubaiDate(now);
  const fraction = dayFraction(now);
  const out: RefreshResult = { campaigns: 0, rows: 0, alertsCreated: 0, autoPaused: [], completed: [], errors: [] };

  const { rows: campaigns } = await db.query<ActiveCampaign>(
    `SELECT c.id, c.name, c.created_by, c.start_date, c.end_date, c.activated_at, c.daily_budget_aed, c.total_budget_cap_aed, c.external_id, c.version, p.selling_price_aed AS price
     FROM campaigns c JOIN products p ON p.workspace_id = c.workspace_id AND p.id = c.product_id
     WHERE c.workspace_id = $1 AND c.status = 'active' ORDER BY c.created_at`, [ws]);
  const { rows: intg } = await db.query<{ mode: string }>(`SELECT mode FROM integration_status WHERE workspace_id = $1 AND provider = 'meta_ads'`, [ws]);
  const provider = deps.providers.forMode(intg[0]?.mode);
  const actor: Actor = { type: 'service' };

  for (const c of campaigns) {
    try {
      await withTx(db, async (client) => {
        const live = (await client.query<{ status: string }>('SELECT status FROM campaigns WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, c.id])).rows[0];
        if (!live || live.status !== 'active') return; // paused or changed since we listed it
        out.campaigns += 1;

        if (c.end_date < today) {
          await provider.completeCampaign(c.external_id, `complete-${c.id}`);
          await client.query(`UPDATE campaigns SET status = 'completed', completed_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, c.id]);
          await client.query(`INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, reason, campaign_version) VALUES ($1,$2,'active','completed','service','End date reached',$3)`, [ws, c.id, c.version]);
          await audit(client, { workspaceId: ws, actor, action: 'campaign.completed', entityType: 'campaign', entityId: c.id, metadata: { reason: 'End date reached' } });
          out.completed.push(c.id);
          return;
        }

        const first = [c.start_date, c.activated_at ? dubaiDate(new Date(c.activated_at)) : today].sort().at(-1)!;
        const last = c.end_date < today ? c.end_date : today;
        const dates: string[] = [];
        for (let d = first < addDays(last, -MAX_BACKFILL_DAYS) ? addDays(last, -MAX_BACKFILL_DAYS) : first; d <= last; d = addDays(d, 1)) dates.push(d);

        const outside = (await client.query<{ s: number }>(
          `SELECT COALESCE(sum(spend_aed), 0) AS s FROM campaign_daily_metrics WHERE workspace_id = $1 AND campaign_id = $2 AND source = 'simulated' AND NOT (metric_date = ANY($3::date[]))`, [ws, c.id, dates])).rows[0]!.s;
        const planned = planDayRows({ campaignId: c.id, dates, today, fraction, dailyBudgetAed: c.daily_budget_aed, priceAed: c.price, capAed: c.total_budget_cap_aed, spentOutsideAed: Number(outside) });

        for (const { date, m } of planned) {
          // GREATEST: a row only ever grows, so an out-of-order or repeated refresh can never reduce reported spend.
          await client.query(
            `INSERT INTO campaign_daily_metrics (workspace_id, campaign_id, metric_date, spend_aed, impressions, clicks, conversions, revenue_aed, source)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'simulated')
             ON CONFLICT (workspace_id, campaign_id, metric_date, source) DO UPDATE SET
               spend_aed = GREATEST(campaign_daily_metrics.spend_aed, EXCLUDED.spend_aed), impressions = GREATEST(campaign_daily_metrics.impressions, EXCLUDED.impressions),
               clicks = GREATEST(campaign_daily_metrics.clicks, EXCLUDED.clicks), conversions = GREATEST(campaign_daily_metrics.conversions, EXCLUDED.conversions),
               revenue_aed = GREATEST(campaign_daily_metrics.revenue_aed, EXCLUDED.revenue_aed), updated_at = now()`,
            [ws, c.id, date, m.spendAed, m.impressions, m.clicks, m.conversions, m.revenueAed]);
          out.rows += 1;
        }

        const spent = Number((await client.query<{ s: number }>(`SELECT COALESCE(sum(spend_aed), 0) AS s FROM campaign_daily_metrics WHERE workspace_id = $1 AND campaign_id = $2 AND source = 'simulated'`, [ws, c.id])).rows[0]!.s);
        const cap = c.total_budget_cap_aed;
        const pct = (spent / cap) * 100;
        for (const threshold of [settings.alertThresholdPct, 100]) {
          if (pct >= threshold - 1e-9 && (threshold < 100 || spent >= cap - 0.005)) out.alertsCreated += await budgetAlert(client, ws, c, threshold, spent, cap);
        }
        if (spent >= cap - 0.005) {
          await provider.pauseCampaign(c.external_id, `pause-cap-${c.id}`);
          await client.query(`UPDATE campaigns SET status = 'paused', updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, c.id]);
          await client.query(`INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, reason, campaign_version) VALUES ($1,$2,'active','paused','service','Spend cap reached (simulated)',$3)`, [ws, c.id, c.version]);
          await audit(client, { workspaceId: ws, actor, action: 'campaign.auto_paused', entityType: 'campaign', entityId: c.id, metadata: { reason: 'cap_reached', spent, cap } });
          out.autoPaused.push(c.id);
        }
      });
    } catch (err) {
      onError?.(c.id, err);
      out.errors.push({ campaignId: c.id, reason: 'Could not refresh simulated metrics' });
    }
  }
  return out;
}

// ---- n8n runs ---------------------------------------------------------------------------------------------------------

/** Hourly tick. A run is only opened for workspaces that have active campaigns. The run key is the Dubai hour, so repeats are idempotent. */
export async function startMetricsRefresh(deps: Pick<TriggerDeps, 'db' | 'tokenSecret' | 'apiBaseUrl'>, now = new Date()) {
  const { db } = deps;
  await failStale(db);
  const { rows } = await db.query<{ workspace_id: string }>(`SELECT DISTINCT workspace_id FROM campaigns WHERE status = 'active' ORDER BY 1`);
  const key = `metrics-${metricsBucket(now)}`;
  const runs: ScheduledRun[] = [];
  const alreadyDone: { workspaceId: string; status: string }[] = [];
  for (const { workspace_id: ws } of rows) {
    const claimed = await claimRun(db, ws, METRICS_KEY, key, 'schedule');
    if (claimed.execute) runs.push({ workspaceId: ws, runId: claimed.run.id, apiBaseUrl: deps.apiBaseUrl, runToken: signRunToken(deps.tokenSecret, claimed.run.id, ws) });
    else alreadyDone.push({ workspaceId: ws, status: claimed.run.status });
  }
  return { bucket: key, runs, alreadyDone };
}

export async function completeMetricsRun(
  deps: MetricsDeps, tokenSecret: string, runId: string, token: string | undefined, log?: (msg: string, err?: unknown) => void, now = new Date(),
) {
  const { db } = deps;
  const run: RunRow = await loadRun(db, runId);
  verifyRunToken(tokenSecret, run.id, run.workspace_id, token);
  if (run.workflow_key !== METRICS_KEY) throw new HttpError(400, 'Run is not a campaign-metrics run', 'wrong_workflow');
  if (run.status === 'succeeded') return mapRun(run);
  if (run.status !== 'running') throw new HttpError(409, `Run is ${run.status}`, 'conflict');

  let result: RefreshResult;
  try {
    result = await refreshCampaignMetrics(deps, run.workspace_id, now, (id, err) => log?.(`metrics refresh failed for campaign ${id}`, err));
  } catch (err) {
    log?.('metrics refresh aborted', err);
    await db.query(`UPDATE workflow_runs SET status = 'failed', error = 'Metrics refresh aborted unexpectedly', finished_at = now() WHERE id = $1 AND status = 'running'`, [run.id]).catch(() => {});
    throw new HttpError(500, 'Metrics refresh aborted unexpectedly', 'metrics_aborted');
  }
  const failed = result.errors.length > 0;
  const { rows } = await db.query<RunRow>(
    `UPDATE workflow_runs SET status = $2, result = $3, error = $4, finished_at = now() WHERE id = $1 AND status = 'running' RETURNING *`,
    [run.id, failed ? 'failed' : 'succeeded', JSON.stringify({ ...result, simulated: true }), failed ? `${result.errors.length} campaign(s) could not be refreshed` : null]);
  await audit(db, { workspaceId: run.workspace_id, actor: { type: 'service' }, action: failed ? 'workflow.failed' : 'workflow.succeeded', entityType: 'workflow_run', entityId: run.id });
  return mapRun(rows[0] ?? run);
}

// ---- reporting ---------------------------------------------------------------------------------------------------------

const num = (v: unknown) => Number(v);

export async function campaignMetrics(db: Db, ws: string, campaignId: string, days = 30) {
  const exists = await db.query('SELECT 1 FROM campaigns WHERE workspace_id = $1 AND id = $2', [ws, campaignId]);
  if (!exists.rows[0]) throw notFound('Campaign');
  const { rows } = await db.query(
    `SELECT metric_date, spend_aed, impressions, clicks, conversions, revenue_aed, source, updated_at FROM campaign_daily_metrics
     WHERE workspace_id = $1 AND campaign_id = $2 AND source = 'simulated' AND metric_date >= $3::date ORDER BY metric_date DESC`, [ws, campaignId, addDays(dubaiDate(), -(days - 1))]);
  const mapped = rows.map((r) => ({
    date: r.metric_date as string, spendAed: num(r.spend_aed), impressions: num(r.impressions), clicks: num(r.clicks), conversions: num(r.conversions), revenueAed: num(r.revenue_aed),
    source: r.source as 'simulated' | 'live', updatedAt: r.updated_at as string,
  }));
  // Real Meta numbers will be reported separately (never added to these). There are none: Meta is not connected.
  return { source: 'simulated' as const, notice: SIMULATED_NOTICE, live: null, days, rows: mapped, totals: summarizeMetrics(mapped) };
}

export async function workspaceReport(db: Db, ws: string, days = 30) {
  const since = addDays(dubaiDate(), -(days - 1));
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.status, c.objective, c.total_budget_cap_aed, c.daily_budget_aed, p.name AS product_name,
            COALESCE(sum(m.spend_aed) FILTER (WHERE m.metric_date >= $2::date), 0) AS spend, COALESCE(sum(m.impressions) FILTER (WHERE m.metric_date >= $2::date), 0) AS impressions,
            COALESCE(sum(m.clicks) FILTER (WHERE m.metric_date >= $2::date), 0) AS clicks, COALESCE(sum(m.conversions) FILTER (WHERE m.metric_date >= $2::date), 0) AS conversions,
            COALESCE(sum(m.revenue_aed) FILTER (WHERE m.metric_date >= $2::date), 0) AS revenue, COALESCE(sum(m.spend_aed), 0) AS lifetime_spend
     FROM campaigns c JOIN products p ON p.workspace_id = c.workspace_id AND p.id = c.product_id
     LEFT JOIN campaign_daily_metrics m ON m.workspace_id = c.workspace_id AND m.campaign_id = c.id AND m.source = 'simulated'
     WHERE c.workspace_id = $1 AND c.status IN ('active','paused','completed') GROUP BY c.id, p.name ORDER BY spend DESC`, [ws, since]);
  const campaigns = rows.map((r) => {
    const t = summarizeMetrics([{ spendAed: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks), conversions: num(r.conversions), revenueAed: num(r.revenue) }]);
    const cap = num(r.total_budget_cap_aed);
    return { id: r.id as string, name: r.name as string, status: r.status as string, objective: r.objective as string, productName: r.product_name as string, dailyBudgetAed: num(r.daily_budget_aed),
      totalBudgetCapAed: cap, lifetimeSpendAed: num(r.lifetime_spend), capUsedPct: cap > 0 ? Math.round((num(r.lifetime_spend) / cap) * 1000) / 10 : 0, ...t };
  });
  return {
    source: 'simulated' as const, notice: SIMULATED_NOTICE, days, campaigns,
    totals: summarizeMetrics(campaigns.map((c) => ({ spendAed: c.spendAed, impressions: c.impressions, clicks: c.clicks, conversions: c.conversions, revenueAed: c.revenueAed }))),
  };
}
