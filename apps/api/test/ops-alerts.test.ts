import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  alertsBucket, completeDailySummaryRun, completeOpsAlertsRun, findCandidates, generateDailySummary, operationsSummary, runOpsAlerts, startDailySummary, startOpsAlerts,
} from '../src/services/operations.js';
import { dubaiDate } from '../src/services/workflows.js';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupOps, type OpsFixtures } from './opsFixtures.js';

let t: TestCtx;
let f: OpsFixtures;
const SCHED = { 'x-scheduler-key': 's'.repeat(30) };
const startDeps = () => ({ db: t.db, tokenSecret: t.config.N8N_SERVICE_KEY, apiBaseUrl: t.config.API_PUBLIC_URL });
const hours = (h: number) => new Date(Date.now() + h * 3_600_000);

beforeAll(async () => { t = await createTestCtx(); f = await setupOps(t); });
afterAll(() => t.close());

const count = async (kind: string) => (await t.db.query('SELECT count(*)::int n FROM notifications WHERE workspace_id = $1 AND kind = $2', [f.ws, kind])).rows[0].n as number;
const recipients = async () => (await t.db.query(`SELECT count(*)::int n FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.role IN ('owner','admin') AND u.is_active`, [f.ws])).rows[0].n as number;
const run = (now = new Date()) => runOpsAlerts(t.db, f.ws, now);
const transition = (id: string, to: string, reason?: string) => f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to, reason });
const shipped = async () => { const id = await f.order([[f.p.mug.id, 1]]); await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped'); return id; };

describe('nothing to say, nothing done', () => {
  it('a workspace with nothing new to announce gets no run at all', async () => {
    await run(); // announce the initial low stock of the fixture product
    const started = await startOpsAlerts(startDeps());
    expect(started.runs.map((r) => r.workspaceId)).not.toContain(f.otherWs);
    expect(started.runs).toHaveLength(0);
    expect((await t.db.query(`SELECT count(*)::int n FROM workflow_runs WHERE workflow_key = 'ops-alerts'`)).rows[0].n).toBe(0);
  });
});

describe('low stock', () => {
  it('is announced once to owners and admins with a link to the product, then never again until restocked', async () => {
    const people = await recipients();
    expect(people).toBe(2);
    const p = (await f.call('POST', f.api('/products'), f.owner, { sku: 'LOW-A', name: 'Low Item', sellingPriceAed: 10 })).json().id as string;
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 3, reason: 'few' });
    const before = await count('low_stock');
    const first = await run(hours(0));
    expect(first.byKind.low_stock).toBeGreaterThanOrEqual(1);
    expect(await count('low_stock')).toBeGreaterThan(before);
    const n = (await t.db.query(`SELECT title, entity_type, entity_id, user_id FROM notifications WHERE kind = 'low_stock' AND entity_id = $1`, [p])).rows;
    expect(n).toHaveLength(people);
    expect(n[0]).toMatchObject({ title: 'Low stock: Low Item', entity_type: 'product' });
    expect(new Set(n.map((r) => r.user_id)).size).toBe(people);

    const after = await count('low_stock');
    expect((await run(hours(1))).notifications).toBe(0);
    expect(await count('low_stock')).toBe(after);

    // restock above the reorder level (5): the flag clears; running short again announces again
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 20, reason: 'restocked' });
    expect((await findCandidates(t.db, f.ws, hours(2))).filter((c) => c.entityId === p)).toHaveLength(0);
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: -21, reason: 'sold' });
    const again = await run(hours(3));
    expect(again.byKind.low_stock).toBeGreaterThanOrEqual(1);
    expect((await t.db.query(`SELECT count(*)::int n FROM notifications WHERE kind = 'low_stock' AND entity_id = $1`, [p])).rows[0].n).toBe(people * 2);
  });

  it('says "Out of stock" at zero, and archived products are not announced', async () => {
    const p = (await f.call('POST', f.api('/products'), f.owner, { sku: 'ZERO-A', name: 'Zero Item', sellingPriceAed: 10 })).json().id as string;
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 1, reason: 'one' });
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: -1, reason: 'sold' });
    const arch = (await f.call('POST', f.api('/products'), f.owner, { sku: 'ARCH-LOW', name: 'Archived Low', sellingPriceAed: 10 })).json().id as string;
    await f.call('POST', f.api(`/inventory/${arch}/adjust`), f.owner, { delta: 1, reason: 'one' });
    await f.call('POST', f.api(`/products/${arch}/archive`), f.owner);
    await run();
    expect((await t.db.query(`SELECT title FROM notifications WHERE kind = 'low_stock' AND entity_id = $1 LIMIT 1`, [p])).rows[0].title).toBe('Out of stock: Zero Item');
    expect((await t.db.query(`SELECT count(*)::int n FROM notifications WHERE entity_id = $1`, [arch])).rows[0].n).toBe(0);
  });
});

describe('delayed shipments and delivery exceptions', () => {
  it('announces a shipment that is past its expected date once, and one in transit for over three days', async () => {
    const late = await shipped();
    const slow = await shipped();
    const fine = await shipped();
    await t.db.query(`UPDATE shipments SET expected_delivery_date = (now() AT TIME ZONE 'Asia/Dubai')::date - 1 WHERE order_id = $1`, [late]);
    await t.db.query(`UPDATE shipments SET expected_delivery_date = NULL, shipped_at = now() - interval '4 days' WHERE order_id = $1`, [slow]);
    const before = await count('delayed_shipment');
    await run();
    expect((await count('delayed_shipment')) - before).toBe(2 * (await recipients()));
    const forOrder = async (id: string) => (await t.db.query(`SELECT count(*)::int n FROM notifications WHERE kind = 'delayed_shipment' AND entity_id = $1`, [id])).rows[0].n;
    expect(await forOrder(late)).toBeGreaterThan(0);
    expect(await forOrder(slow)).toBeGreaterThan(0);
    expect(await forOrder(fine)).toBe(0);
    const total = await count('delayed_shipment');
    await run();
    expect(await count('delayed_shipment')).toBe(total);
  });

  it('announces a delivery exception, and a delivered shipment is never "delayed"', async () => {
    const id = await shipped();
    await f.call('POST', f.api(`/orders/${id}/shipment/exception`), f.owner, { kind: 'damaged', note: 'Box crushed' });
    await run();
    const rows = (await t.db.query(`SELECT title, body FROM notifications WHERE kind = 'shipment_exception' AND entity_id = $1`, [id])).rows;
    expect(rows).toHaveLength(await recipients());
    expect(rows[0].body).toContain('damaged');
    await f.call('POST', f.api(`/orders/${id}/shipment/exception/resolve`), f.owner, { note: 'Replacement sent' });
    await f.call('POST', f.api(`/orders/${id}/transition`), f.owner, { to: 'delivered' });
    await t.db.query(`UPDATE shipments SET expected_delivery_date = (now() AT TIME ZONE 'Asia/Dubai')::date - 5 WHERE order_id = $1`, [id]);
    await run();
    expect((await t.db.query(`SELECT count(*)::int n FROM notifications WHERE kind = 'delayed_shipment' AND entity_id = $1`, [id])).rows[0].n).toBe(0);
  });
});

describe('thresholds: orders, complaints and returns waiting', () => {
  it('orders: confirmed after 24h, processing after 48h, ready to ship after 48h; never before', async () => {
    const a = await f.order([[f.p.mug.id, 1]]); await f.advance(a, 'confirmed');
    const b = await f.order([[f.p.mug.id, 1]]); await f.advance(b, 'confirmed', 'processing');
    const c = await f.order([[f.p.mug.id, 1]]); await f.advance(c, 'confirmed', 'processing', 'ready_to_ship');
    const waiting = async (h: number) => (await findCandidates(t.db, f.ws, hours(h))).filter((x) => x.kind === 'order_awaiting_action').map((x) => x.entityId);
    expect(await waiting(23)).not.toContain(a);
    expect(await waiting(25)).toContain(a);
    expect(await waiting(25)).not.toContain(b);
    expect(await waiting(47)).not.toContain(b);
    expect(await waiting(49)).toEqual(expect.arrayContaining([a, b, c]));
    // a draft or delivered order is never "waiting"
    const draft = await f.order([[f.p.mug.id, 1]]);
    expect(await waiting(500)).not.toContain(draft);
    await run(hours(49));
    const n = await count('order_awaiting_action');
    await run(hours(50));
    expect(await count('order_awaiting_action')).toBe(n);
    // moving the order forward changes its state, so it is announced again for the new state if it stalls again
    await transition(a, 'processing');
    expect((await waiting(100)).includes(a)).toBe(true);
  });

  it('complaints: open ones older than 48h are announced once; resolved ones and fresh ones are not', async () => {
    const fresh = (await f.call('POST', f.api('/complaints'), f.owner, { subject: 'Fresh issue', description: 'Just now', severity: 'low' })).json().complaint.id as string;
    const old = (await f.call('POST', f.api('/complaints'), f.owner, { subject: 'Old issue', description: 'Days ago', severity: 'high' })).json().complaint.id as string;
    const solved = (await f.call('POST', f.api('/complaints'), f.owner, { subject: 'Solved issue', description: 'Done', severity: 'low' })).json().complaint.id as string;
    await f.call('PATCH', f.api(`/complaints/${solved}`), f.owner, { status: 'resolved', resolution: 'Handled' });
    await t.db.query(`UPDATE complaints SET created_at = now() - interval '3 days' WHERE id IN ($1, $2)`, [old, solved]);
    await run();
    const forC = async (id: string) => (await t.db.query(`SELECT count(*)::int n FROM notifications WHERE kind = 'complaint_unresolved' AND entity_id = $1`, [id])).rows[0].n;
    expect(await forC(old)).toBe(await recipients());
    expect(await forC(fresh)).toBe(0);
    expect(await forC(solved)).toBe(0);
    expect((await findCandidates(t.db, f.ws, hours(49))).some((c) => c.entityId === fresh)).toBe(true);
    await run(hours(49));
    expect(await forC(old)).toBe(await recipients()); // still just one announcement
  });

  it('returns: a request waiting more than 24h for a decision is announced once', async () => {
    const id = await f.order([[f.p.mug.id, 2]]);
    await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered');
    const item = (await f.call('GET', f.api(`/orders/${id}`), f.owner)).json().items[0].id;
    const rid = (await f.call('POST', f.api(`/orders/${id}/returns`), f.operator, { reasonCode: 'damaged', items: [{ orderItemId: item, quantity: 1 }] })).json().return.id as string;
    expect((await findCandidates(t.db, f.ws, hours(23))).some((c) => c.entityId === rid)).toBe(false);
    expect((await findCandidates(t.db, f.ws, hours(25))).some((c) => c.entityId === rid)).toBe(true);
    await run(hours(25));
    await run(hours(30));
    expect((await t.db.query(`SELECT count(*)::int n FROM notifications WHERE kind = 'return_pending' AND entity_id = $1`, [rid])).rows[0].n).toBe(await recipients());
    await f.call('POST', f.api(`/returns/${rid}/approve`, ), f.admin, {});
    expect((await findCandidates(t.db, f.ws, hours(100))).some((c) => c.entityId === rid)).toBe(false);
  });
});

describe('no duplicates, even when runs overlap', () => {
  it('two runs at the same moment create each notification once', async () => {
    const p = (await f.call('POST', f.api('/products'), f.owner, { sku: 'RACE-LOW', name: 'Race Low', sellingPriceAed: 10 })).json().id as string;
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 2, reason: 'few' });
    const ship = await shipped();
    await t.db.query(`UPDATE shipments SET expected_delivery_date = (now() AT TIME ZONE 'Asia/Dubai')::date - 2 WHERE order_id = $1`, [ship]);
    const all = await Promise.all([run(), run(), run()]);
    expect(all.reduce((a, r) => a + r.errors.length, 0)).toBe(0);
    const per = async (id: string) => (await t.db.query('SELECT count(*)::int n FROM notifications WHERE entity_id = $1', [id])).rows[0].n;
    expect(await per(p)).toBe(await recipients());
    expect(await per(ship)).toBe(await recipients());
  });
});

describe('failures are visible and recoverable', () => {
  const trigger = async (on: boolean) => {
    if (on) {
      await t.db.query(`CREATE OR REPLACE FUNCTION fail_notif() RETURNS trigger AS $$ BEGIN IF NEW.kind = 'complaint_unresolved' THEN RAISE EXCEPTION 'simulated database failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await t.db.query('CREATE TRIGGER fail_notif_trg BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fail_notif()');
    } else await t.db.query('DROP TRIGGER IF EXISTS fail_notif_trg ON notifications');
  };

  it('one failing alert does not block or duplicate the others; the run is marked failed with a visible reason; a retry in the same slot recovers', async () => {
    const stuck = (await f.call('POST', f.api('/complaints'), f.owner, { subject: 'Stuck complaint', description: 'Open for ages', severity: 'high' })).json().complaint.id as string;
    await t.db.query(`UPDATE complaints SET created_at = now() - interval '4 days' WHERE id = $1`, [stuck]);
    const p = (await f.call('POST', f.api('/products'), f.owner, { sku: 'FAIL-LOW', name: 'Fail Low', sellingPriceAed: 10 })).json().id as string;
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 1, reason: 'one' });

    await trigger(true);
    const started = await startOpsAlerts(startDeps());
    const r = started.runs.find((x) => x.workspaceId === f.ws)!;
    expect(r).toBeTruthy();
    const errors: string[] = [];
    const done = await completeOpsAlertsRun(t.db, t.config.N8N_SERVICE_KEY, r.runId, r.runToken, (m) => errors.push(m));
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/could not be processed/);
    expect((done.result as { errors: unknown[] }).errors).toHaveLength(1);
    expect(errors.length).toBe(1);
    const per = async (id: string) => (await t.db.query('SELECT count(*)::int n FROM notifications WHERE entity_id = $1', [id])).rows[0].n;
    expect(await per(p)).toBe(await recipients()); // the independent alert still went out
    expect(await per(stuck)).toBe(0); // the failed one left nothing half-done

    await trigger(false);
    const retry = await startOpsAlerts(startDeps());
    const r2 = retry.runs.find((x) => x.workspaceId === f.ws)!;
    expect(r2.runId).toBe(r.runId); // the same run is reopened, not a second one
    const ok = await completeOpsAlertsRun(t.db, t.config.N8N_SERVICE_KEY, r2.runId, r2.runToken);
    expect(ok.status).toBe('succeeded');
    expect(ok.attempts).toBe(2);
    expect(await per(stuck)).toBe(await recipients());
    expect(await per(p)).toBe(await recipients()); // not duplicated by the retry
  });

  it('a succeeded run is not run again, and a repeat callback changes nothing', async () => {
    const again = await startOpsAlerts(startDeps());
    expect(again.runs.filter((r) => r.workspaceId === f.ws)).toHaveLength(0);
    const run1 = (await t.db.query(`SELECT id FROM workflow_runs WHERE workflow_key = 'ops-alerts' AND workspace_id = $1`, [f.ws])).rows[0].id as string;
    const { signRunToken } = await import('../src/services/workflows.js');
    const token = signRunToken(t.config.N8N_SERVICE_KEY, run1, f.ws);
    const before = (await t.db.query('SELECT count(*)::int n FROM notifications')).rows[0].n;
    const res = await t.app.inject({ method: 'POST', url: `/api/service/runs/${run1}/ops-alerts`, headers: { 'x-run-token': token } });
    expect(res.statusCode).toBe(200);
    expect(res.json().run.status).toBe('succeeded');
    expect((await t.db.query('SELECT count(*)::int n FROM notifications')).rows[0].n).toBe(before);
  });

  it('an engine failure report marks the run failed and keeps the reason', async () => {
    const p = (await f.call('POST', f.api('/products'), f.owner, { sku: 'NEXT-LOW', name: 'Next Low', sellingPriceAed: 10 })).json().id as string;
    await f.call('POST', f.api(`/inventory/${p}/adjust`), f.owner, { delta: 1, reason: 'one' });
    const next = new Date(Date.now() + 40 * 60_000); // another 30-minute slot
    const s = await startOpsAlerts(startDeps(), next);
    const r = s.runs.find((x) => x.workspaceId === f.ws)!;
    const fail = await t.app.inject({ method: 'POST', url: `/api/service/runs/${r.runId}/fail`, headers: { 'x-run-token': r.runToken }, payload: { message: 'n8n could not reach the API' } });
    expect(fail.json().run).toMatchObject({ status: 'failed', error: 'n8n could not reach the API' });
    const retry = await startOpsAlerts(startDeps(), next);
    expect(retry.runs.find((x) => x.workspaceId === f.ws)?.runId).toBe(r.runId);
  });
});

describe('service endpoints are locked down', () => {
  const url = '/api/service/schedules/ops-alerts/start';
  it('need the scheduler key; a run token is checked and bound to the workflow', async () => {
    expect((await t.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url, headers: { 'x-scheduler-key': 'x'.repeat(30) } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url, headers: SCHED })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: '/api/service/schedules/ops-daily-summary/start' })).statusCode).toBe(401);
    const s = await startDailySummary(startDeps(), new Date(Date.now() + 5 * 86_400_000));
    const r = s.runs.find((x) => x.workspaceId === f.ws)!;
    expect((await t.app.inject({ method: 'POST', url: `/api/service/runs/${r.runId}/ops-daily-summary`, headers: { 'x-run-token': 'f'.repeat(64) } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: `/api/service/runs/${r.runId}/ops-alerts`, headers: { 'x-run-token': r.runToken } })).json().error).toBe('wrong_workflow');
    // the user-facing API cannot start these workflows by hand
    expect((await f.call('POST', f.api('/automation/workflows/ops-alerts/run'), f.owner, undefined, { 'idempotency-key': 'abcdefgh-1' })).statusCode).toBe(404);
  });

  it('alert bucket changes every 30 minutes', () => {
    expect(alertsBucket(new Date('2026-10-22T10:00:00Z'))).toBe('2026-10-22T14:00');
    expect(alertsBucket(new Date('2026-10-22T10:29:59Z'))).toBe('2026-10-22T14:00');
    expect(alertsBucket(new Date('2026-10-22T10:30:00Z'))).toBe('2026-10-22T14:30');
  });
});

describe('daily summary', () => {
  it('is stored once per day, replaced on a rerun, and announced once to owners and admins', async () => {
    const day = new Date(Date.now() + 9 * 86_400_000);
    const a = await generateDailySummary(t.db, f.ws, day);
    const b = await generateDailySummary(t.db, f.ws, day);
    expect(a.date).toBe(dubaiDate(day));
    expect(a.notifications).toBe(await recipients());
    expect(b.notifications).toBe(0);
    const rows = (await t.db.query('SELECT payload FROM daily_summaries WHERE workspace_id = $1 AND summary_date = $2', [f.ws, a.date])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.orders.byStatus).toBeDefined();
    expect(rows[0].payload.thresholds.confirmedHours).toBe(24);
    expect((await t.db.query(`SELECT count(*)::int n FROM notifications WHERE kind = 'daily_summary' AND dedupe_key = $1`, [`summary:${a.date}`])).rows[0].n).toBe(await recipients());
  });

  it('the scheduled run opens once per day per workspace, completes, and a repeat is harmless', async () => {
    const day = new Date(Date.now() + 12 * 86_400_000);
    const s1 = await startDailySummary(startDeps(), day);
    expect(s1.runs.map((r) => r.workspaceId).sort()).toEqual([f.ws, f.otherWs].sort());
    const s2 = await startDailySummary(startDeps(), day);
    expect(s2.runs).toHaveLength(0);
    const mine = s1.runs.find((r) => r.workspaceId === f.ws)!;
    const done = await completeDailySummaryRun(t.db, t.config.N8N_SERVICE_KEY, mine.runId, mine.runToken, undefined, day);
    expect(done.status).toBe('succeeded');
    const again = await completeDailySummaryRun(t.db, t.config.N8N_SERVICE_KEY, mine.runId, mine.runToken, undefined, day);
    expect(again.status).toBe('succeeded');
    expect((await t.db.query(`SELECT count(*)::int n FROM daily_summaries WHERE workspace_id = $1 AND summary_date = $2`, [f.ws, dubaiDate(day)])).rows[0].n).toBe(1);
    const list = (await f.call('GET', f.api('/operations/daily-summaries'), f.viewer)).json().summaries;
    expect(list.some((s: { date: string }) => s.date === dubaiDate(day))).toBe(true);
    expect((await f.call('GET', `/api/w/${f.otherWs}/operations/daily-summaries`, f.other)).json().summaries).toEqual([]); // the other workspace never sees this workspace's summaries
  });
});

describe('operations summary', () => {
  it('matches the data, is read-only for viewers and private to the workspace', async () => {
    const s = (await f.call('GET', f.api('/operations/summary'), f.viewer)).json();
    const total = (await t.db.query('SELECT count(*)::int n FROM orders WHERE workspace_id = $1', [f.ws])).rows[0].n;
    expect(Object.values(s.orders.byStatus as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(total);
    const delayed = (await t.db.query(`SELECT count(*)::int n FROM shipments WHERE workspace_id = $1 AND status IN ('in_transit','out_for_delivery') AND (expected_delivery_date < (now() AT TIME ZONE 'Asia/Dubai')::date OR shipped_at < now() - interval '3 days')`, [f.ws])).rows[0].n;
    expect(s.fulfilment.delayed).toBe(delayed);
    expect(s.complaints.open).toBe((await t.db.query(`SELECT count(*)::int n FROM complaints WHERE workspace_id = $1 AND status IN ('open','investigating')`, [f.ws])).rows[0].n);
    expect(s.providers).toEqual({ shipping: 'mock', payment: 'mock', store: 'mock' });
    expect(s.thresholds).toMatchObject({ confirmedHours: 24, complaintHours: 48, delayedDays: 3 });
    const theirs = (await f.call('GET', `/api/w/${f.otherWs}/operations/summary`, f.other)).json();
    expect(theirs.orders.byStatus).toMatchObject({ confirmed: 0, shipped: 0 });
    expect(theirs.inventory.tracked).toBe(0);
    expect((await f.call('GET', f.api('/operations/summary'), f.other)).statusCode).toBe(404);
    expect((await operationsSummary(t.db, f.ws)).orders.open).toBe(s.orders.open);
  });

  it('the provider panel states demo mode and lists the credentials that would be needed, never their values', async () => {
    const res = (await f.call('GET', f.api('/operations/providers'), f.viewer)).json();
    expect(res.providers.map((p: { provider: string }) => p.provider)).toEqual(['shipping', 'payment', 'store']);
    for (const p of res.providers) {
      expect(p).toMatchObject({ mode: 'mock', demoMode: true, adapter: 'mock', liveEnabledInThisBuild: false });
      expect(p.missingCredentials.length).toBeGreaterThan(0);
    }
    expect(res.providers[0].required.map((r: { env: string }) => r.env)).toEqual(['CARRIER_API_KEY', 'CARRIER_ACCOUNT']);
    expect(res.notice).toMatch(/DEMO MODE/);
  });
});
