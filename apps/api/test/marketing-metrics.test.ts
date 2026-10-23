import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completeMetricsRun, metricsBucket, planDayRows, refreshCampaignMetrics, startMetricsRefresh } from '../src/services/marketingMetrics.js';
import { dubaiDate } from '../src/services/workflows.js';
import { setupMarketing, plusDays, type MarketingFixtures } from './marketingFixtures.js';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let f: MarketingFixtures;
const SCHED = { 'x-scheduler-key': 's'.repeat(30) };
// A virtual clock: each call is one hour later, starting a few hours from now. Dates for metrics follow it.
// Aligned to the top of an hour, so adding a few minutes stays inside the same hourly run bucket.
let virtual = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 2 * 3_600_000;
const clock = () => new Date((virtual += 3_600_000));
const deps = () => ({ db: t.db, providers: t.adsRegistry });
const startDeps = () => ({ db: t.db, tokenSecret: t.config.N8N_SERVICE_KEY, apiBaseUrl: t.config.API_PUBLIC_URL });

beforeAll(async () => { t = await createTestCtx(); f = await setupMarketing(t); });
afterAll(() => t.close());

const rows = async (id: string, source = 'simulated') =>
  (await t.db.query('SELECT metric_date, spend_aed, impressions, clicks, conversions, revenue_aed, source FROM campaign_daily_metrics WHERE campaign_id = $1 AND source = $2 ORDER BY metric_date', [id, source])).rows;
const totalSpend = async (id: string) => Number((await t.db.query("SELECT COALESCE(sum(spend_aed),0) s FROM campaign_daily_metrics WHERE campaign_id = $1 AND source = 'simulated'", [id])).rows[0].s);
/** Makes a campaign look as if it started `daysAgo` days ago (the API only accepts future start dates). */
const backdate = (id: string, daysAgo: number, endInDays = 60) =>
  t.db.query("UPDATE campaigns SET start_date = $2, end_date = $3, activated_at = now() - ($4 || ' days')::interval WHERE id = $1", [id, plusDays(-daysAgo), plusDays(endInDays), String(daysAgo)]);
const notifications = async (kind = 'budget_threshold') => (await t.db.query("SELECT n.dedupe_key, n.title, u.email FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.kind = $1 ORDER BY n.dedupe_key, u.email", [kind])).rows;

describe('planDayRows: the spend cap is a hard ceiling', () => {
  const base = { campaignId: 'c1', today: '2026-10-05', fraction: 1, dailyBudgetAed: 100, priceAed: 79, capAed: 1000, spentOutsideAed: 0 };
  const dates = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05'];

  it('never lets cumulative spend exceed the cap, scaling the other numbers with it', () => {
    const rowsOut = planDayRows({ ...base, dates, capAed: 250 });
    const spent = rowsOut.reduce((a, r) => a + r.m.spendAed, 0);
    expect(spent).toBeLessThanOrEqual(250.005);
    expect(spent).toBeGreaterThan(249);
    const last = rowsOut.filter((r) => r.m.spendAed === 0);
    expect(last.length).toBeGreaterThan(0);
    for (const r of last) expect(r.m).toEqual({ spendAed: 0, impressions: 0, clicks: 0, conversions: 0, revenueAed: 0 });
  });
  it('accounts for spend that is already recorded outside the window', () => {
    const rowsOut = planDayRows({ ...base, dates: ['2026-10-05'], capAed: 100, spentOutsideAed: 90 });
    expect(rowsOut[0]!.m.spendAed).toBeLessThanOrEqual(10);
  });
  it('spends nothing when the cap is already used up', () => {
    expect(planDayRows({ ...base, dates: ['2026-10-05'], spentOutsideAed: 1000 })[0]!.m.spendAed).toBe(0);
  });
  it('is deterministic, and today\'s row grows with the fraction of the day', () => {
    expect(planDayRows({ ...base, dates })).toEqual(planDayRows({ ...base, dates }));
    const early = planDayRows({ ...base, dates: ['2026-10-05'], fraction: 0.25 })[0]!.m.spendAed;
    const late = planDayRows({ ...base, dates: ['2026-10-05'], fraction: 0.75 })[0]!.m.spendAed;
    expect(late).toBeGreaterThan(early);
  });
});

describe('refreshing simulated metrics', () => {
  it('writes rows only for ACTIVE campaigns, all labelled simulated', async () => {
    const act = await f.campaign();
    const approved = await f.campaign({}, 'approved');
    const draft = await f.campaign({}, 'draft');
    const paused = await f.campaign();
    await f.call('POST', f.api(`/campaigns/${paused}/pause`), f.operator);
    await Promise.all([act, paused].map((id) => backdate(id, 2)));

    const r = await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(r.errors).toEqual([]);
    expect((await rows(act)).length).toBe(3);
    for (const id of [approved, draft, paused]) expect(await rows(id)).toEqual([]);
    const all = (await t.db.query("SELECT DISTINCT source FROM campaign_daily_metrics")).rows.map((x) => x.source);
    expect(all).toEqual(['simulated']);
  });

  it('is idempotent: repeating a refresh at the same moment changes nothing', async () => {
    const id = await f.campaign();
    await backdate(id, 3);
    const now = clock();
    await refreshCampaignMetrics(deps(), f.ws, now);
    const first = await rows(id);
    const again = await refreshCampaignMetrics(deps(), f.ws, now);
    expect(again.alertsCreated).toBe(0);
    expect(await rows(id)).toEqual(first);
    expect(first).toHaveLength(4);
  });

  it('only ever grows today\'s row through the day, and never rewrites history', async () => {
    const id = await f.campaign();
    await backdate(id, 2);
    const morning = new Date(`${dubaiDate(new Date(Date.now()))}T03:00:00Z`); // 07:00 Dubai
    const evening = new Date(`${dubaiDate(new Date(Date.now()))}T17:00:00Z`); // 21:00 Dubai
    await refreshCampaignMetrics(deps(), f.ws, morning);
    const a = await rows(id);
    await refreshCampaignMetrics(deps(), f.ws, evening);
    const b = await rows(id);
    expect(b.length).toBe(a.length);
    for (let i = 0; i < a.length; i++) {
      expect(Number(b[i]!.spend_aed)).toBeGreaterThanOrEqual(Number(a[i]!.spend_aed));
      if (i < a.length - 1) expect(b[i]).toEqual(a[i]); // past days are final
    }
    expect(Number(b.at(-1)!.spend_aed)).toBeGreaterThan(Number(a.at(-1)!.spend_aed));
  });

  it('a row that is already higher is not reduced by a refresh', async () => {
    const id = await f.campaign();
    await backdate(id, 1);
    const now = clock();
    await refreshCampaignMetrics(deps(), f.ws, now);
    await t.db.query("UPDATE campaign_daily_metrics SET clicks = clicks + 500 WHERE campaign_id = $1", [id]);
    const before = await rows(id);
    await refreshCampaignMetrics(deps(), f.ws, now);
    expect(await rows(id)).toEqual(before);
  });

  it('never records more than the daily budget on any day', async () => {
    const id = await f.campaign({ dailyBudgetAed: 100, totalBudgetCapAed: 5000 });
    await backdate(id, 25);
    await refreshCampaignMetrics(deps(), f.ws, clock());
    for (const r of await rows(id)) expect(Number(r.spend_aed)).toBeLessThanOrEqual(100);
  });

  it('only touches the workspace it is asked to refresh', async () => {
    const otherAdmin = f.other;
    const theirs = (await f.call('POST', `/api/w/${f.otherWs}/products`, otherAdmin, { sku: 'O-1', name: 'Other Product', sellingPriceAed: 100 })).json();
    const oid = (await t.db.query(
      `INSERT INTO campaigns (workspace_id, name, objective, product_id, status, daily_budget_aed, total_budget_cap_aed, start_date, end_date, activated_at)
       VALUES ($1,'Theirs','sales',$2,'active',50,500,$3,$4, now() - interval '2 days') RETURNING id`, [f.otherWs, theirs.id, plusDays(-2), plusDays(30)])).rows[0].id as string;
    await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(await rows(oid)).toEqual([]);
    await refreshCampaignMetrics(deps(), f.otherWs, clock());
    expect((await rows(oid)).length).toBeGreaterThan(0);
  });

  it('completes a campaign whose end date has passed, with a status event', async () => {
    const id = await f.campaign();
    await t.db.query("UPDATE campaigns SET start_date = $2, end_date = $3, activated_at = now() - interval '12 days' WHERE id = $1", [id, plusDays(-10), plusDays(-1)]);
    const r = await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(r.completed).toContain(id);
    const d = (await f.call('GET', f.api(`/campaigns/${id}`), f.owner)).json();
    expect(d.campaign.status).toBe('completed');
    expect(d.statusHistory[0]).toMatchObject({ to: 'completed', actor: 'Automation', reason: 'End date reached' });
    expect(await rows(id)).toEqual([]);
  });
});

describe('budget thresholds, alerts and the cap', () => {
  it('raises an in-app alert at the threshold, once, for the creator and for owners and admins only', async () => {
    const id = await f.campaign({ dailyBudgetAed: 100, totalBudgetCapAed: 300 });
    await backdate(id, 2); // three days of spend, roughly 90 percent of the cap
    const before = (await notifications()).length;
    const r1 = await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(r1.alertsCreated).toBeGreaterThan(0);
    const mine = (await notifications()).filter((n) => n.dedupe_key === `budget:${id}:80`);
    expect(mine.map((n) => n.email)).toEqual(['admin@nexa.demo', 'owner@nexa.demo']); // not the operator or viewer
    expect(mine[0]!.title).toContain('80%');
    expect(mine[0]!.title).toContain('simulated');
    expect((await notifications()).length).toBeGreaterThan(before);
    const r2 = await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(r2.alertsCreated).toBe(0);
    expect((await notifications()).filter((n) => n.dedupe_key === `budget:${id}:80`)).toHaveLength(2);
  });

  it('shows the alert to the person it was sent to, labelled as simulated demo data', async () => {
    const list = (await f.call('GET', f.api('/notifications'), f.owner)).json().notifications as { title: string; body: string; kind: string }[];
    const alert = list.find((n) => n.kind === 'budget_threshold')!;
    expect(alert.body).toContain('demo data, not Meta account data');
    expect((await f.call('GET', f.api('/notifications'), f.operator)).json().notifications.some((n: { kind: string }) => n.kind === 'budget_threshold')).toBe(false);
  });

  it('uses the workspace alert threshold', async () => {
    await f.call('PATCH', f.api('/marketing/settings'), f.admin, { alertThresholdPct: 40 });
    try {
      const id = await f.campaign({ dailyBudgetAed: 100, totalBudgetCapAed: 1000 });
      await backdate(id, 4);
      await refreshCampaignMetrics(deps(), f.ws, clock());
      expect((await notifications()).some((n) => n.dedupe_key === `budget:${id}:40`.replace(':40', ':40'))).toBe(true);
      expect((await notifications()).some((n) => n.dedupe_key === `budget:${id}:80`)).toBe(false);
    } finally {
      await f.call('PATCH', f.api('/marketing/settings'), f.admin, { alertThresholdPct: 80 });
    }
  });

  it('stops at the cap: spend never exceeds it, the campaign is paused automatically, and a cap alert is raised', async () => {
    const id = await f.campaign({ dailyBudgetAed: 100, totalBudgetCapAed: 150 });
    await backdate(id, 4);
    const r = await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(r.autoPaused).toContain(id);
    expect(await totalSpend(id)).toBeLessThanOrEqual(150.005);
    expect(await totalSpend(id)).toBeGreaterThan(149.9);
    const d = (await f.call('GET', f.api(`/campaigns/${id}`), f.owner)).json();
    expect(d.campaign.status).toBe('paused');
    expect(d.statusHistory[0]).toMatchObject({ to: 'paused', actor: 'Automation', reason: 'Spend cap reached (simulated)' });
    expect(d.simulated.capUsedPct).toBeGreaterThanOrEqual(99.9);
    expect((await notifications()).some((n) => n.dedupe_key === `budget:${id}:100` && n.title.includes('Budget cap reached'))).toBe(true);
    expect((await t.db.query("SELECT count(*)::int n FROM audit_events WHERE action = 'campaign.auto_paused' AND entity_id = $1", [id])).rows[0].n).toBe(1);
    // A paused campaign is not refreshed again.
    const before = await rows(id);
    await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(await rows(id)).toEqual(before);
    // And it cannot simply be resumed past the cap.
    expect((await f.call('POST', f.api(`/campaigns/${id}/resume`), f.admin)).json().error).toBe('cap_reached');
  });

  it('the cap pauses through the provider, so a real provider would be stopped too', async () => {
    const id = await f.campaign({ dailyBudgetAed: 100, totalBudgetCapAed: 120 });
    await backdate(id, 3);
    await refreshCampaignMetrics(deps(), f.ws, clock());
    expect(t.ads.calls.some((c) => c.action === 'pause' && c.key === `pause-cap-${id}`)).toBe(true);
  });
});

describe('simulated numbers are labelled everywhere and cannot be mistaken for Meta data', () => {
  let id: string;
  beforeAll(async () => {
    id = await f.campaign({ dailyBudgetAed: 100, totalBudgetCapAed: 5000 });
    await backdate(id, 4);
    await refreshCampaignMetrics(deps(), f.ws, clock());
  });

  it('the metrics endpoint says SIMULATED, reports no live data, and tags every row', async () => {
    const res = (await f.call('GET', f.api(`/campaigns/${id}/metrics?days=30`), f.viewer)).json();
    expect(res).toMatchObject({ source: 'simulated', live: null });
    expect(res.notice).toContain('SIMULATED');
    expect(res.notice).toContain('not Meta account data');
    expect(res.rows.length).toBeGreaterThanOrEqual(5); // the virtual clock may have rolled into another day
    expect(res.rows.every((r: { source: string }) => r.source === 'simulated')).toBe(true);
  });

  it('derives CTR, CPC, CPA and ROAS only where the data exists', async () => {
    const res = (await f.call('GET', f.api(`/campaigns/${id}/metrics`), f.owner)).json();
    const sum = (k: string) => res.rows.reduce((a: number, r: Record<string, number>) => a + r[k]!, 0);
    expect(res.totals.spendAed).toBeCloseTo(sum('spendAed'), 2);
    expect(res.totals.cpaAed).toBeCloseTo(sum('spendAed') / sum('conversions'), 1);
    expect(res.totals.roas).toBeCloseTo(sum('revenueAed') / sum('spendAed'), 1);
    expect(res.totals.ctr).toBeGreaterThan(0);
    const empty = await f.campaign({}, 'draft');
    const none = (await f.call('GET', f.api(`/campaigns/${empty}/metrics`), f.owner)).json();
    expect(none.rows).toEqual([]);
    expect(none.totals).toMatchObject({ spendAed: 0, cpaAed: null, roas: null, ctr: null });
  });

  it('a live-labelled row, if one ever existed, is never added into the simulated totals or the report', async () => {
    const before = (await f.call('GET', f.api(`/campaigns/${id}/metrics`), f.owner)).json();
    const reportBefore = (await f.call('GET', f.api('/marketing/report'), f.owner)).json();
    await t.db.query("INSERT INTO campaign_daily_metrics (workspace_id, campaign_id, metric_date, spend_aed, clicks, source) VALUES ($1,$2,current_date - 40,9999,999,'live')", [f.ws, id]);
    await t.db.query("INSERT INTO campaign_daily_metrics (workspace_id, campaign_id, metric_date, spend_aed, clicks, source) VALUES ($1,$2,current_date,8888,888,'live')", [f.ws, id]);
    const after = (await f.call('GET', f.api(`/campaigns/${id}/metrics`), f.owner)).json();
    expect(after.totals).toEqual(before.totals);
    expect(after.rows).toEqual(before.rows);
    expect(JSON.stringify((await f.call('GET', f.api('/marketing/report'), f.owner)).json())).toBe(JSON.stringify(reportBefore));
    expect((await f.call('GET', f.api(`/campaigns/${id}`), f.owner)).json().simulated.spentAed).toBe(before.totals.spendAed);
  });

  it('the workspace report is labelled and totals add up', async () => {
    const rep = (await f.call('GET', f.api('/marketing/report?days=30'), f.owner)).json();
    expect(rep).toMatchObject({ source: 'simulated', days: 30 });
    expect(rep.notice).toContain('SIMULATED');
    const spend = rep.campaigns.reduce((a: number, c: { spendAed: number }) => a + c.spendAed, 0);
    expect(rep.totals.spendAed).toBeCloseTo(spend, 1);
    const c = rep.campaigns.find((x: { id: string }) => x.id === id);
    expect(c).toMatchObject({ productName: f.healthy.name, status: 'active' });
    expect(c.capUsedPct).toBeGreaterThan(0);
    expect((await f.call('GET', f.api('/marketing/report?days=0'), f.owner)).statusCode).toBe(400);
    expect((await f.call('GET', f.api('/marketing/report?days=500'), f.owner)).statusCode).toBe(400);
  });

  it('nothing in the API can create a metric row: there is no write endpoint for metrics', async () => {
    for (const method of ['POST', 'PATCH'] as const) {
      expect((await f.call(method, f.api(`/campaigns/${id}/metrics`), f.admin, { spendAed: 1 })).statusCode).toBe(404);
    }
  });

  it('metrics of another workspace\'s campaign are not reachable', async () => {
    expect((await f.call('GET', `/api/w/${f.otherWs}/campaigns/${id}/metrics`, f.other)).statusCode).toBe(404);
    expect((await f.call('GET', f.api(`/campaigns/${id}/metrics`), f.other)).statusCode).toBe(404);
    expect((await f.call('GET', f.api('/marketing/report'), f.other)).statusCode).toBe(404);
  });
});

describe('n8n schedule: idempotent runs, bounded retries, visible failures, recovery', () => {
  it('requires the scheduler key', async () => {
    const url = '/api/service/schedules/campaign-metrics/start';
    expect((await t.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url, headers: { 'x-scheduler-key': 'x'.repeat(40) } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url, headers: { 'x-scheduler-key': 'y'.repeat(30) } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url, headers: SCHED })).statusCode).toBe(200);
  });

  it('metricsBucket is the Dubai hour', () => {
    expect(metricsBucket(new Date('2026-10-22T19:30:00Z'))).toBe('2026-10-22T23');
    expect(metricsBucket(new Date('2026-10-22T20:00:00Z'))).toBe('2026-10-23T00');
  });

  it('opens a run only for workspaces that have an active campaign, and is idempotent within the hour', async () => {
    await t.db.query("UPDATE campaigns SET status = 'paused' WHERE status = 'active'"); // every workspace
    const none = await startMetricsRefresh(startDeps(), clock());
    expect(none.runs).toEqual([]);

    const id = await f.campaign();
    const now = clock();
    const a = await startMetricsRefresh(startDeps(), now);
    expect(a.runs.map((r) => r.workspaceId)).toEqual([f.ws]);
    expect(a.bucket).toBe(`metrics-${metricsBucket(now)}`);
    const b = await startMetricsRefresh(startDeps(), new Date(now.getTime() + 600_000));
    expect(b.runs).toEqual([]);
    expect(b.alreadyDone).toEqual([{ workspaceId: f.ws, status: 'running' }]);
    await t.db.query("UPDATE workflow_runs SET status = 'succeeded' WHERE workflow_key = 'campaign-metrics'");
    await t.db.query('UPDATE campaigns SET status = $2 WHERE id = $1', [id, 'paused']);
  });

  it('the callback refreshes the metrics and records a run labelled simulated; repeating it is harmless', async () => {
    const id = await f.campaign();
    await backdate(id, 1);
    const now = clock();
    const { runs } = await startMetricsRefresh(startDeps(), now);
    const r = runs.find((x) => x.workspaceId === f.ws)!;
    const done = await completeMetricsRun(deps(), t.config.N8N_SERVICE_KEY, r.runId, r.runToken, undefined, now);
    expect(done).toMatchObject({ status: 'succeeded', triggeredBy: 'schedule', result: { simulated: true, errors: [] } });
    expect((done.result as { campaigns: number }).campaigns).toBeGreaterThan(0);
    const snapshot = await rows(id);
    expect(snapshot.length).toBeGreaterThanOrEqual(2);
    const again = await completeMetricsRun(deps(), t.config.N8N_SERVICE_KEY, r.runId, r.runToken, undefined, now);
    expect(again).toEqual(done);
    expect(await rows(id)).toEqual(snapshot);
    await t.db.query('UPDATE campaigns SET status = $2 WHERE id = $1', [id, 'paused']);
  });

  it('rejects wrong tokens, other runs\' tokens and runs of another workflow', async () => {
    const id = await f.campaign();
    const { runs } = await startMetricsRefresh(startDeps(), clock());
    const r = runs[0]!;
    const url = (rid: string) => `/api/service/runs/${rid}/campaign-metrics`;
    expect((await t.app.inject({ method: 'POST', url: url(r.runId) })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: url(r.runId), headers: { 'x-run-token': 'f'.repeat(64) } })).statusCode).toBe(401);
    await t.app.inject({ method: 'POST', url: `/api/w/${f.ws}/automation/workflows/product-rescore/run`, headers: { ...t.auth(f.owner), 'idempotency-key': 'metrics-wrong-wf-1' } });
    const rescore = t.engine.calls.at(-1)!.payload;
    expect((await t.app.inject({ method: 'POST', url: url(rescore.runId), headers: { 'x-run-token': rescore.runToken } })).json().error).toBe('wrong_workflow');
    expect((await t.app.inject({ method: 'POST', url: url(r.runId), headers: { 'x-run-token': r.runToken } })).statusCode).toBe(200);
    await t.db.query('UPDATE campaigns SET status = $2 WHERE id = $1', [id, 'paused']);
  });

  it('one failing campaign fails the run visibly without blocking the others; a retry in the same hour recovers with no duplicates', async () => {
    await t.db.query("UPDATE campaigns SET status = 'paused' WHERE status = 'active'");
    const good = await f.campaign({ name: 'Good one' });
    const bad = await f.campaign({ name: 'Bad one' });
    await backdate(good, 1); await backdate(bad, 1);
    await t.db.query(`
      CREATE FUNCTION nexa_fail_bad_campaign() RETURNS trigger AS $$
      BEGIN IF NEW.campaign_id = '${bad}' THEN RAISE EXCEPTION 'simulated failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER nexa_bad_campaign BEFORE INSERT ON campaign_daily_metrics FOR EACH ROW EXECUTE FUNCTION nexa_fail_bad_campaign();`);
    const now = clock();
    let runId = '', runToken = '';
    try {
      const { runs } = await startMetricsRefresh(startDeps(), now);
      ({ runId, runToken } = runs[0]!);
      const done = await completeMetricsRun(deps(), t.config.N8N_SERVICE_KEY, runId, runToken, undefined, now);
      expect(done).toMatchObject({ status: 'failed', error: '1 campaign(s) could not be refreshed', result: { errors: [{ campaignId: bad, reason: 'Could not refresh simulated metrics' }] } });
      expect(JSON.stringify(done)).not.toContain('simulated failure');
      expect((await rows(good)).length).toBeGreaterThanOrEqual(2);
      expect(await rows(bad)).toEqual([]);
    } finally {
      await t.db.query('DROP TRIGGER nexa_bad_campaign ON campaign_daily_metrics; DROP FUNCTION nexa_fail_bad_campaign();');
    }
    const goodBefore = await rows(good);
    const retry = await startMetricsRefresh(startDeps(), new Date(now.getTime() + 300_000));
    expect(retry.runs.map((r) => r.runId)).toEqual([runId]);
    const done2 = await completeMetricsRun(deps(), t.config.N8N_SERVICE_KEY, runId, retry.runs[0]!.runToken, undefined, now);
    expect(done2).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await rows(bad)).length).toBe(goodBefore.length);
    expect(await rows(good)).toEqual(goodBefore); // the healthy campaign was not touched again
    await t.db.query("UPDATE campaigns SET status = 'paused' WHERE id = ANY($1::uuid[])", [[good, bad]]);
  });

  it('a failure reported by n8n marks the run failed and the next tick retries it', async () => {
    const id = await f.campaign();
    const now = clock();
    const { runs } = await startMetricsRefresh(startDeps(), now);
    const r = runs[0]!;
    const fail = await t.app.inject({ method: 'POST', url: `/api/service/runs/${r.runId}/fail`, headers: { 'x-run-token': r.runToken }, payload: { message: 'n8n could not reach the API' } });
    expect(fail.json().run).toMatchObject({ status: 'failed', error: 'n8n could not reach the API' });
    const retry = await startMetricsRefresh(startDeps(), now);
    expect(retry.runs.map((x) => x.runId)).toEqual([r.runId]);
    await t.db.query('UPDATE campaigns SET status = $2 WHERE id = $1', [id, 'paused']);
  });

  it('appears in the automation catalogue as schedule-only', async () => {
    const wf = (await f.call('GET', f.api('/automation/workflows'), f.admin)).json();
    expect(wf.workflows.find((w: { key: string }) => w.key === 'campaign-metrics')).toMatchObject({ manual: false, name: 'Simulated campaign metrics' });
    expect((await f.call('POST', f.api('/automation/workflows/campaign-metrics/run'), f.owner, undefined)).statusCode).toBeGreaterThanOrEqual(400);
  });
});
