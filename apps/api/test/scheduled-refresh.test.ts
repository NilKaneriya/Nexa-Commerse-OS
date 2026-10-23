import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dubaiDate } from '../src/services/workflows.js';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string;
let ws: string, otherWs: string;
const SCHED_KEY = 's'.repeat(30);

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  ws = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;
});
afterAll(() => t.close());

// null means "send no key at all"; undefined means "use the correct key".
const start = (key: string | null = SCHED_KEY) =>
  t.app.inject({ method: 'POST', url: '/api/service/schedules/product-rescore/start', headers: key ? { 'x-scheduler-key': key } : {} });
const rescore = (runId: string, token: string) =>
  t.app.inject({ method: 'POST', url: `/api/service/runs/${runId}/product-rescore`, headers: { 'x-run-token': token } });
const fail = (runId: string, token: string, message = 'boom') =>
  t.app.inject({ method: 'POST', url: `/api/service/runs/${runId}/fail`, headers: { 'x-run-token': token }, payload: { message } });
const scores = async (w = ws) => (await t.db.query('SELECT count(*)::int n FROM product_scores WHERE workspace_id = $1', [w])).rows[0].n as number;

describe('dubaiDate', () => {
  it('uses the Asia/Dubai calendar day, not UTC', () => {
    expect(dubaiDate(new Date('2026-10-22T19:59:00Z'))).toBe('2026-10-22');
    expect(dubaiDate(new Date('2026-10-22T20:01:00Z'))).toBe('2026-10-23'); // already 00:01 in Dubai
  });
});

describe('scheduled product-score refresh', () => {
  let runs: { workspaceId: string; runId: string; runToken: string; apiBaseUrl: string }[];

  it('rejects a missing, wrong or look-alike key', async () => {
    expect((await start(null)).statusCode).toBe(401);
    expect((await start('wrong-key-wrong-key-wrong-key-xx')).statusCode).toBe(401);
    expect((await start('s'.repeat(29))).statusCode).toBe(401);
    expect((await t.db.query('SELECT count(*)::int n FROM workflow_runs')).rows[0].n).toBe(0);
  });

  it('does not accept a per-run token or the JWT secret as a scheduler key', async () => {
    expect((await start('y'.repeat(30))).statusCode).toBe(401); // N8N_SERVICE_KEY value
    expect((await start('x'.repeat(40))).statusCode).toBe(401); // JWT secret value
  });

  it('opens exactly one run per workspace, bound to that workspace by a token', async () => {
    const res = await start();
    expect(res.statusCode).toBe(200);
    runs = res.json().runs;
    expect(res.json().date).toBe(dubaiDate());
    expect(runs.map((r) => r.workspaceId).sort()).toEqual([ws, otherWs].sort());
    const { rows } = await t.db.query("SELECT idempotency_key, triggered_by, status FROM workflow_runs");
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.idempotency_key === `scheduled-${dubaiDate()}` && r.triggered_by === 'schedule' && r.status === 'running')).toBe(true);
  });

  it('is idempotent: a repeated tick opens nothing and reports what already exists', async () => {
    const again = await start();
    expect(again.json().runs).toEqual([]);
    expect(again.json().alreadyDone).toHaveLength(2);
    expect((await t.db.query('SELECT count(*)::int n FROM workflow_runs')).rows[0].n).toBe(2);
  });

  it('a run token completes only its own workspace run', async () => {
    const mine = runs.find((r) => r.workspaceId === ws)!;
    const theirs = runs.find((r) => r.workspaceId === otherWs)!;
    expect((await rescore(theirs.runId, mine.runToken)).statusCode).toBe(401);
    expect((await rescore(mine.runId, 'a'.repeat(64))).statusCode).toBe(401);
    expect(await scores()).toBe(0);

    const ok = await rescore(mine.runId, mine.runToken);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().run.status).toBe('succeeded');
    expect(ok.json().run.triggeredBy).toBe('schedule');
    expect(await scores()).toBe(4);
    expect(await scores(otherWs)).toBe(0); // the other client's data was not touched
  });

  it('retries a failed scheduled run on the next tick, and leaves succeeded runs alone', async () => {
    const theirs = runs.find((r) => r.workspaceId === otherWs)!;
    expect((await fail(theirs.runId, theirs.runToken, 'upstream down')).json().run.status).toBe('failed');

    const tick = await start();
    expect(tick.json().runs).toHaveLength(1); // only the failed workspace is reopened
    expect(tick.json().runs[0].workspaceId).toBe(otherWs);
    expect(tick.json().alreadyDone).toEqual([{ workspaceId: ws, status: 'succeeded' }]);
    const { rows } = await t.db.query('SELECT attempts, status FROM workflow_runs WHERE id = $1', [theirs.runId]);
    expect(rows[0]).toEqual({ attempts: 2, status: 'running' });
    expect(await scores()).toBe(4); // no double scoring for the succeeded workspace
  });

  it('reopens runs that never reported back after the stale timeout', async () => {
    await t.db.query("UPDATE workflow_runs SET started_at = now() - interval '10 minutes' WHERE workspace_id = $1", [otherWs]);
    const tick = await start();
    expect(tick.json().runs.map((r: { workspaceId: string }) => r.workspaceId)).toEqual([otherWs]);
    const { rows } = await t.db.query('SELECT attempts FROM workflow_runs WHERE workspace_id = $1', [otherWs]);
    expect(rows[0].attempts).toBe(3);
  });

  it('warns on the dashboard when the schedule has gone quiet for over 36 hours', async () => {
    const ov = async () => (await t.app.inject({ method: 'GET', url: `/api/w/${ws}/overview`, headers: t.auth(owner) })).json();
    expect((await ov()).alerts.some((a: { message: string }) => a.message.includes('daily score refresh'))).toBe(false);
    await t.db.query("UPDATE workflow_runs SET started_at = now() - interval '40 hours' WHERE workspace_id = $1", [ws]);
    expect((await ov()).alerts.some((a: { message: string }) => a.message.includes('daily score refresh'))).toBe(true);
  });

  it('shows scheduled runs and the schedule description to members only', async () => {
    const ok = await t.app.inject({ method: 'GET', url: `/api/w/${ws}/automation/workflows`, headers: t.auth(viewer) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().schedule).toContain('06:00');
    expect(ok.json().runs.some((r: { triggeredBy: string }) => r.triggeredBy === 'schedule')).toBe(true);
    const other = await t.login('owner@other.demo');
    const denied = await t.app.inject({ method: 'GET', url: `/api/w/${ws}/automation/workflows`, headers: t.auth(other) });
    expect(denied.statusCode).toBe(404);
  });
});

describe('scoring refresh failures', () => {
  let victim: string;

  it('one failing product fails the run visibly without blocking the others', async () => {
    victim = (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku = 'NX-MSG-003'", [ws])).rows[0].id;
    await t.db.query(`
      CREATE FUNCTION fail_for_victim() RETURNS trigger AS $$
      BEGIN
        IF NEW.product_id = '${victim}' THEN RAISE EXCEPTION 'simulated scoring failure'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_victim BEFORE INSERT ON product_scores FOR EACH ROW EXECUTE FUNCTION fail_for_victim();`);
    const before = await scores();

    const trig = await t.app.inject({
      method: 'POST', url: `/api/w/${ws}/automation/workflows/product-rescore/run`, headers: { ...t.auth(owner), 'idempotency-key': 'failure-scenario-1' },
    });
    expect(trig.statusCode).toBe(202);
    const { runId, runToken } = t.engine.calls.at(-1)!.payload;
    const done = await rescore(runId, runToken);
    expect(done.statusCode).toBe(200);
    const run = done.json().run;
    expect(run.status).toBe('failed');
    expect(run.error).toBe('1 product(s) could not be scored');
    expect(run.result.scored).toBe(3);
    expect(run.result.errors).toEqual([{ productId: victim, reason: 'Unexpected error while scoring' }]);
    expect(run.result.errors[0].reason).not.toContain('simulated'); // internal detail is not leaked
    expect(await scores()).toBe(before + 3);

    const ov = (await t.app.inject({ method: 'GET', url: `/api/w/${ws}/overview`, headers: t.auth(owner) })).json();
    expect(ov.alerts.some((a: { severity: string; message: string }) => a.severity === 'error' && a.message.includes('could not be scored'))).toBe(true);
  });

  it('a failed run cannot be completed again, but can be retried with the same key once the fault is fixed', async () => {
    const { runId, runToken } = t.engine.calls.at(-1)!.payload;
    expect((await rescore(runId, runToken)).statusCode).toBe(409);

    await t.db.query('DROP TRIGGER fail_victim ON product_scores; DROP FUNCTION fail_for_victim();');
    const retry = await t.app.inject({
      method: 'POST', url: `/api/w/${ws}/automation/workflows/product-rescore/run`, headers: { ...t.auth(owner), 'idempotency-key': 'failure-scenario-1' },
    });
    expect(retry.json().run.attempts).toBe(2);
    expect(retry.json().run.status).toBe('running');
    const next = t.engine.calls.at(-1)!.payload;
    const done = await rescore(next.runId, next.runToken);
    expect(done.json().run.status).toBe('succeeded');
    expect(done.json().run.result.errors).toEqual([]);
  });

  it('products without a quote are skipped (expected), not counted as failures', async () => {
    const trig = await t.app.inject({
      method: 'POST', url: `/api/w/${ws}/automation/workflows/product-rescore/run`, headers: { ...t.auth(owner), 'idempotency-key': 'skip-scenario-1' },
    });
    expect(trig.statusCode).toBe(202);
    const { runId, runToken } = t.engine.calls.at(-1)!.payload;
    const run = (await rescore(runId, runToken)).json().run;
    expect(run.status).toBe('succeeded');
    expect(run.result.skipped).toHaveLength(1);
    expect(run.result.errors).toEqual([]);
  });

  it('the workflow failure report endpoint marks a running run failed with a bounded message', async () => {
    await t.app.inject({ method: 'POST', url: `/api/w/${ws}/automation/workflows/product-rescore/run`, headers: { ...t.auth(owner), 'idempotency-key': 'engine-failure-1' } });
    const { runId, runToken } = t.engine.calls.at(-1)!.payload;
    const res = await fail(runId, runToken, 'x'.repeat(2000));
    expect(res.statusCode).toBe(400); // over the 500-char limit is rejected, not stored
    const ok = await fail(runId, runToken, 'n8n could not reach the API');
    expect(ok.json().run).toMatchObject({ status: 'failed', error: 'n8n could not reach the API' });
  });
});
