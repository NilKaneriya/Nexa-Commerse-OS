import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let tok: string;
let ws: string;
const runUrl = () => `/api/w/${ws}/automation/workflows/product-rescore/run`;

beforeAll(async () => {
  t = await createTestCtx();
  tok = await t.login('owner@nexa.demo');
  ws = t.seed.workspaces.demo;
});
afterAll(() => t.close());

const trigger = (key?: string) =>
  t.app.inject({ method: 'POST', url: runUrl(), headers: { ...t.auth(tok), ...(key ? { 'idempotency-key': key } : {}) } });
const callback = (runId: string, token: string | undefined, path = 'product-rescore', payload?: object) =>
  t.app.inject({ method: 'POST', url: `/api/service/runs/${runId}/${path}`, headers: token ? { 'x-run-token': token } : {}, payload });
const scoreCount = async () => (await t.db.query('SELECT count(*) AS n FROM product_scores WHERE workspace_id = $1', [ws])).rows[0].n as number;

describe('product-rescore workflow round trip', () => {
  it('requires an Idempotency-Key', async () => {
    expect((await trigger()).statusCode).toBe(400);
  });

  it('triggers the engine, then the callback completes the run and stores scores', async () => {
    const res = await trigger('rescore-2026-10-22');
    expect(res.statusCode).toBe(202);
    const run = res.json().run;
    expect(run.status).toBe('running');
    expect(t.engine.calls).toHaveLength(1);
    const { runToken, runId } = t.engine.calls[0]!.payload;
    expect(runId).toBe(run.id);

    expect(await scoreCount()).toBe(0);
    const done = await callback(runId, runToken);
    expect(done.statusCode).toBe(200);
    expect(done.json().run.status).toBe('succeeded');
    // 4 seeded products have quotes; NX-CAM-005 has none and is reported as skipped, not as an error.
    expect(done.json().run.result.scored).toBe(4);
    expect(done.json().run.result.skipped).toHaveLength(1);
    expect(await scoreCount()).toBe(4);
  });

  it('is idempotent: same key does not re-fire the engine, and a repeated callback does not rescore', async () => {
    const again = await trigger('rescore-2026-10-22');
    expect(again.statusCode).toBe(200);
    expect(again.json().reused).toBe(true);
    expect(t.engine.calls).toHaveLength(1);

    const { runToken, runId } = t.engine.calls[0]!.payload;
    const dup = await callback(runId, runToken);
    expect(dup.statusCode).toBe(200);
    expect(await scoreCount()).toBe(4);
  });

  it('rejects callbacks with a missing, wrong, or other-run token', async () => {
    const first = t.engine.calls[0]!.payload;
    expect((await callback(first.runId, undefined)).statusCode).toBe(401);
    expect((await callback(first.runId, 'f'.repeat(64))).statusCode).toBe(401);

    await trigger('rescore-second-run');
    const second = t.engine.calls[1]!.payload;
    expect((await callback(second.runId, first.runToken)).statusCode).toBe(401);
  });

  it('marks the run failed when the engine is unreachable, and retries safely with the same key', async () => {
    t.engine.failNext = true;
    const res = await trigger('rescore-retry-me');
    const failed = res.json().run;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('Could not reach fake-n8n');
    const callsBefore = t.engine.calls.length;

    const retry = await trigger('rescore-retry-me');
    expect(retry.json().run.id).toBe(failed.id);
    expect(retry.json().run.status).toBe('running');
    expect(retry.json().run.attempts).toBe(2);
    expect(t.engine.calls.length).toBe(callsBefore + 1);
  });

  it('lets the workflow report a failure, which cannot then be completed', async () => {
    await trigger('rescore-will-fail');
    const { runId, runToken } = t.engine.calls.at(-1)!.payload;
    const f = await callback(runId, runToken, 'fail', { message: 'upstream step blew up' });
    expect(f.json().run.status).toBe('failed');
    expect((await callback(runId, runToken)).statusCode).toBe(409);
  });

  it('shows runs and the failed-run alert on the dashboard endpoints', async () => {
    const wf = (await t.app.inject({ method: 'GET', url: `/api/w/${ws}/automation/workflows`, headers: t.auth(tok) })).json();
    expect(wf.workflows[0].key).toBe('product-rescore');
    expect(wf.runs.length).toBeGreaterThanOrEqual(4);
    const ov = (await t.app.inject({ method: 'GET', url: `/api/w/${ws}/overview`, headers: t.auth(tok) })).json();
    expect(ov.alerts.some((a: { severity: string }) => a.severity === 'error')).toBe(true);
  });

  it('rejects unknown workflow keys', async () => {
    const res = await t.app.inject({
      method: 'POST', url: `/api/w/${ws}/automation/workflows/nope/run`, headers: { ...t.auth(tok), 'idempotency-key': 'unknown-key-1' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('records audit events for triggers and completions', async () => {
    const events = (await t.app.inject({ method: 'GET', url: `/api/w/${ws}/audit`, headers: t.auth(tok) })).json().events;
    const actions = events.map((e: { action: string }) => e.action);
    expect(actions).toContain('workflow.triggered');
    expect(actions).toContain('workflow.succeeded');
    expect(actions).toContain('workflow.trigger_failed');
  });
});

describe('run history limit', () => {
  it('returns 25 runs by default and honours an explicit limit between 1 and 200', async () => {
    for (let i = 0; i < 3; i++) await trigger(`limit-test-key-${i}`);
    const list = async (qs = '') => t.app.inject({ method: 'GET', url: `/api/w/${ws}/automation/workflows${qs}`, headers: t.auth(tok) });
    const all = (await list()).json().runs.length;
    expect(all).toBeGreaterThanOrEqual(3);
    expect((await list('?limit=1')).json().runs).toHaveLength(1);
    expect((await list('?limit=200')).json().runs.length).toBe(all);
    expect((await list('?limit=0')).statusCode).toBe(400);
    expect((await list('?limit=201')).statusCode).toBe(400);
    expect((await list('?limit=abc')).statusCode).toBe(400);
  });
});
