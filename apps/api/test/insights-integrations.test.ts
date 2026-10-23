import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MarketingProviderRegistry } from '../src/adapters/marketingProvider.js';
import { OpsProviderRegistry } from '../src/adapters/opsProviders.js';
import { buildApp } from '../src/app.js';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupInsights, type InsightsFx } from './insightsFixtures.js';

let t: TestCtx;
let f: InsightsFx;
let app: FastifyInstance; // same database, n8n probe under test control
const n8n = { up: true, throws: false };
let ws: string;
let admin: string;

const get = async (url: string, token = f.owner, a = app) => a.inject({ method: 'GET', url, headers: t.auth(token) });
const list = async (token = f.owner) => (await get(`/api/w/${ws}/integrations`, token)).json().integrations as any[];
const find = async (provider: string) => (await list()).find((i) => i.provider === provider);
const post = (provider: string, token: string, a = app) => a.inject({ method: 'POST', url: `/api/w/${ws}/integrations/${provider}/test`, headers: t.auth(token) });

beforeAll(async () => {
  t = await createTestCtx();
  f = await setupInsights(t);
  ws = t.seed.workspaces.demo;
  await t.addMember('admin-int@nexa.demo', 'admin');
  admin = await t.login('admin-int@nexa.demo');
  app = await buildApp({
    config: t.config, db: t.db, engine: t.engine, n8nProbe: async () => { if (n8n.throws) throw new Error('boom'); return n8n.up; },
  });
  await app.ready();
});
afterAll(async () => { await app.close(); await t.close(); });

describe('GET /integrations', () => {
  it('lists the seven providers with the full shape', async () => {
    const items = await list();
    expect(items.map((i) => i.provider)).toEqual(['n8n', 'whatsapp', 'meta_ads', 'shipping', 'payment', 'store', 'ai_provider']);
    for (const i of items) {
      expect(Object.keys(i).sort()).toEqual([
        'canTest', 'capabilities', 'connected', 'demo', 'instructions', 'label', 'lastError', 'lastErrorAt', 'lastSuccessAt', 'liveEnabledInThisBuild', 'missingCredentials', 'mode',
        'provider', 'purpose', 'requiredCredentials', 'requiredPermissions', 'retry', 'status',
      ]);
    }
  });

  it('n8n is connected only when the health check passes', async () => {
    n8n.up = true;
    const up = await find('n8n');
    expect(up).toMatchObject({ connected: true, status: 'connected', retry: null, liveEnabledInThisBuild: true, canTest: true });
    n8n.up = false;
    const down = await find('n8n');
    expect(down).toMatchObject({ connected: false, status: 'error' });
    expect(down.retry).toContain('Start n8n');
    n8n.up = true;
    n8n.throws = true;
    expect(await find('n8n')).toMatchObject({ connected: false, status: 'error' }); // a throwing probe never becomes a 500
    n8n.throws = false;
  });

  it('the default app (no n8n reachable) reports n8n as not connected', async () => {
    const items = (await get(`/api/w/${ws}/integrations`, f.owner, t.app)).json().integrations;
    expect(items.find((i: { provider: string }) => i.provider === 'n8n')).toMatchObject({ connected: false, status: 'error' });
  });

  it('every mock provider is demo and never connected', async () => {
    n8n.up = true;
    for (const p of ['whatsapp', 'meta_ads', 'shipping', 'payment', 'store', 'ai_provider']) {
      const i = await find(p);
      expect(i, p).toMatchObject({ mode: 'mock', status: 'demo', connected: false, demo: true, liveEnabledInThisBuild: false });
      expect(i.missingCredentials.length).toBeGreaterThan(0);
    }
  });

  it('shows credential names for each provider and never any value', async () => {
    const byProvider = Object.fromEntries((await list()).map((i) => [i.provider, i]));
    expect(byProvider.whatsapp.requiredCredentials.map((c: { env: string }) => c.env)).toEqual(['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN']);
    expect(byProvider.meta_ads.requiredCredentials.map((c: { env: string }) => c.env)).toEqual(['META_APP_ID', 'META_APP_SECRET', 'META_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID', 'META_PAGE_ID']);
    expect(byProvider.shipping.requiredCredentials.map((c: { env: string }) => c.env)).toEqual(['CARRIER_API_KEY', 'CARRIER_ACCOUNT']);
    expect(byProvider.payment.requiredCredentials.map((c: { env: string }) => c.env)).toEqual(['PAYMENT_SECRET_KEY']);
    expect(byProvider.store.requiredCredentials.map((c: { env: string }) => c.env)).toEqual(['STORE_URL', 'STORE_ACCESS_TOKEN']);
    expect(byProvider.meta_ads.requiredPermissions).toEqual(['ads_management', 'ads_read']);
    expect(byProvider.n8n.requiredCredentials).toEqual([]);
  });

  it('configured credentials are not listed as missing and their values never appear', async () => {
    const secretApp = await buildApp({
      config: t.config, db: t.db, engine: t.engine, n8nProbe: async () => true,
      marketing: new MarketingProviderRegistry(undefined, { appId: 'SECRET-APP-ID-111', appSecret: 'SECRET-APP-SECRET-222', accessToken: 'SECRET-TOKEN-333', adAccountId: 'act_SECRET444', pageId: 'SECRET-PAGE-555' }),
      ops: new OpsProviderRegistry(undefined, undefined, undefined, { carrierApiKey: 'SECRET-CARRIER-666', paymentSecretKey: 'SECRET-PAY-777', storeUrl: 'https://secret-store.example', storeAccessToken: 'SECRET-STORE-888' }),
    });
    await secretApp.ready();
    const res = await get(`/api/w/${ws}/integrations`, f.owner, secretApp);
    const items = res.json().integrations;
    for (const v of ['SECRET-APP-ID-111', 'SECRET-APP-SECRET-222', 'SECRET-TOKEN-333', 'act_SECRET444', 'SECRET-PAGE-555', 'SECRET-CARRIER-666', 'SECRET-PAY-777', 'SECRET-STORE-888']) expect(res.body).not.toContain(v);
    expect(res.body).not.toContain('secret-store.example');
    expect(items.find((i: { provider: string }) => i.provider === 'meta_ads').missingCredentials).toEqual([]);
    expect(items.find((i: { provider: string }) => i.provider === 'shipping').missingCredentials).toEqual(['CARRIER_ACCOUNT']);
    expect(items.find((i: { provider: string }) => i.provider === 'store').missingCredentials).toEqual([]);
    // having every credential still does not connect anything
    expect(items.every((i: { provider: string; connected: boolean }) => i.provider === 'n8n' || i.connected === false)).toBe(true);
    await secretApp.close();
  });

  it('reads mode from integration_status and derives status from it', async () => {
    const w = await f.fresh();
    const mode = async (p: string) => (await get(`/api/w/${w.ws}/integrations`)).json().integrations.find((i: { provider: string }) => i.provider === p);
    await t.db.query('DELETE FROM integration_status WHERE workspace_id = $1', [w.ws]);
    expect(await mode('whatsapp')).toMatchObject({ mode: 'mock', status: 'demo', demo: true }); // default with no row
    await w.setMode('whatsapp', 'live');
    expect(await mode('whatsapp')).toMatchObject({ mode: 'live', status: 'not_configured', demo: false, connected: false });
    await w.setMode('whatsapp', 'disabled');
    expect(await mode('whatsapp')).toMatchObject({ mode: 'disabled', status: 'not_configured', demo: true, connected: false });
    // all credentials present but live selected: still not connected, flagged as an error state (live is not implemented)
    await w.setMode('shipping', 'live');
    expect(await mode('shipping')).toMatchObject({ mode: 'live', connected: false });
  });

  it('n8n timestamps come from workflow_runs; ads success comes from the simulated metrics run', async () => {
    const w = await f.fresh();
    const run = (key: string, status: string, error: string | null, finished: string, idem: string) =>
      t.db.query(`INSERT INTO workflow_runs (workspace_id, workflow_key, status, idempotency_key, triggered_by, error, started_at, finished_at) VALUES ($1,$2,$3,$4,'test',$5,$6::timestamptz,$6::timestamptz)`, [w.ws, key, status, idem, error, finished]);
    await run('product-rescore', 'succeeded', null, '2026-10-01T10:00:00Z', 'a');
    await run('product-rescore', 'succeeded', null, '2026-10-02T10:00:00Z', 'b');
    await run('campaign-metrics', 'succeeded', null, '2026-10-02T11:00:00Z', 'm1');
    await run('ops-alerts', 'failed', 'older failure', '2026-10-03T10:00:00Z', 'c');
    await run('ops-alerts', 'failed', 'latest failure', '2026-10-04T10:00:00Z', 'd');
    const items = (await get(`/api/w/${w.ws}/integrations`)).json().integrations;
    const n = items.find((i: { provider: string }) => i.provider === 'n8n');
    expect(n).toMatchObject({ lastSuccessAt: '2026-10-02T11:00:00.000Z', lastError: 'latest failure', lastErrorAt: '2026-10-04T10:00:00.000Z' });
    const ads = items.find((i: { provider: string }) => i.provider === 'meta_ads');
    expect(ads.lastSuccessAt).toBe('2026-10-02T11:00:00.000Z');
    expect(ads.capabilities.join(' ')).toMatch(/SIMULATED/);
    expect(ads.lastError).toBeNull();
    for (const p of ['shipping', 'payment', 'store', 'whatsapp', 'ai_provider']) {
      const i = items.find((x: { provider: string }) => x.provider === p);
      expect([i.lastSuccessAt, i.lastError, i.lastErrorAt]).toEqual([null, null, null]);
    }
  });

  it('is workspace scoped: another workspace is refused, a viewer can read', async () => {
    expect((await get(`/api/w/${ws}/integrations`, f.other)).statusCode).toBe(404);
    expect((await get(`/api/w/${ws}/integrations`, f.viewer)).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: `/api/w/${ws}/integrations` })).statusCode).toBe(401);
  });
});

describe('POST /integrations/:provider/test', () => {
  const auditRows = async (provider: string) =>
    (await t.db.query(`SELECT metadata, actor_user_id FROM audit_events WHERE workspace_id = $1 AND action = 'integration.tested' AND metadata->>'provider' = $2 ORDER BY id`, [ws, provider])).rows;

  it('requires an admin: viewer and operator are refused, nothing is audited', async () => {
    const before = (await auditRows('whatsapp')).length;
    expect((await post('whatsapp', f.viewer)).statusCode).toBe(403);
    expect((await post('whatsapp', f.operator)).statusCode).toBe(403);
    expect((await post('whatsapp', f.other)).statusCode).toBe(404);
    expect((await auditRows('whatsapp')).length).toBe(before);
  });

  it('unknown provider is 404', async () => {
    expect((await post('nope', f.owner)).statusCode).toBe(404);
    expect((await post('nope', admin)).statusCode).toBe(404);
  });

  it('n8n: a real health ping, ok true when up and ok false when down, both audited', async () => {
    n8n.up = true;
    const ok = await post('n8n', admin);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ provider: 'n8n', ok: true, result: 'connected' });
    expect(Date.parse(ok.json().testedAt)).not.toBeNaN();
    n8n.up = false;
    const bad = (await post('n8n', f.owner)).json();
    expect(bad).toMatchObject({ provider: 'n8n', ok: false, result: 'unreachable' });
    expect(bad.message).toContain('Start it');
    n8n.up = true;
    const rows = await auditRows('n8n');
    expect(rows.map((r) => r.metadata)).toEqual([{ provider: 'n8n', ok: true, result: 'connected' }, { provider: 'n8n', ok: false, result: 'unreachable' }]);
  });

  it('mock providers: ok false with result demo and an honest message, never an external call', async () => {
    for (const p of ['whatsapp', 'meta_ads', 'shipping', 'payment', 'store', 'ai_provider']) {
      const res = (await post(p, admin)).json();
      expect(res, p).toMatchObject({ provider: p, ok: false, result: 'demo' });
      expect(res.message).toContain('demo mode');
    }
    // nothing was sent or booked through any provider
    expect(t.channel.outbox).toHaveLength(0);
    expect(t.ads.calls).toHaveLength(0);
    expect(t.carrier.calls).toHaveLength(0);
    expect(t.payment.calls).toHaveLength(0);
  });

  it('live mode without credentials is not_configured and names what is missing; the message carries names only', async () => {
    const w = await f.fresh();
    await w.setMode('meta_ads', 'live');
    await w.setMode('shipping', 'live');
    const meta = await app.inject({ method: 'POST', url: `/api/w/${w.ws}/integrations/meta_ads/test`, headers: t.auth(f.owner) });
    expect(meta.json()).toMatchObject({ ok: false, result: 'not_configured' });
    expect(meta.json().message).toContain('META_ACCESS_TOKEN');
    const ship = await app.inject({ method: 'POST', url: `/api/w/${w.ws}/integrations/shipping/test`, headers: t.auth(f.owner) });
    expect(ship.json().message).toContain('CARRIER_API_KEY');
  });

  it('live mode WITH credentials is not_enabled: the build refuses to go live', async () => {
    const w = await f.fresh();
    await w.setMode('payment', 'live');
    const withCreds = await buildApp({ config: t.config, db: t.db, engine: t.engine, n8nProbe: async () => true, ops: new OpsProviderRegistry(undefined, undefined, undefined, { paymentSecretKey: 'SECRET-PAY-999' }) });
    await withCreds.ready();
    const res = await withCreds.inject({ method: 'POST', url: `/api/w/${w.ws}/integrations/payment/test`, headers: t.auth(f.owner) });
    expect(res.json()).toMatchObject({ ok: false, result: 'not_enabled' });
    expect(res.body).not.toContain('SECRET-PAY-999');
    const list2 = await withCreds.inject({ method: 'GET', url: `/api/w/${w.ws}/integrations`, headers: t.auth(f.owner) });
    expect(list2.json().integrations.find((i: { provider: string }) => i.provider === 'payment')).toMatchObject({ mode: 'live', connected: false, missingCredentials: [] });
    await withCreds.close();
  });

  it('audit rows are workspace scoped, record the actor and contain no secrets', async () => {
    const rows = await auditRows('meta_ads');
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toMatch(/token|secret|password/i);
    const all = (await t.db.query(`SELECT workspace_id, actor_type, actor_user_id FROM audit_events WHERE action = 'integration.tested' AND metadata->>'provider' = 'whatsapp'`)).rows;
    expect(all.every((r) => r.workspace_id === ws && r.actor_type === 'user' && r.actor_user_id)).toBe(true);
  });
});
