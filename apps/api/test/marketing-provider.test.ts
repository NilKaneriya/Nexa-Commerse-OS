import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MarketingProviderError, MarketingProviderRegistry, MetaMarketingProvider, MockMarketingProvider, META_REQUIRED_CREDENTIALS, missingMetaCredentials,
  type CampaignPublishRequest, type MetaConfig,
} from '../src/adapters/marketingProvider.js';
import { buildApp } from '../src/app.js';
import { redactDeep, redactString } from '../src/redact.js';
import { createTestCtx, PASSWORD, type TestCtx } from './helpers.js';
import { createPool } from '../src/db/pool.js';

const SECRETS: Required<MetaConfig> = {
  appId: '1234567890123', appSecret: 'APP-SECRET-VALUE-abcdef', accessToken: 'EAAB-ACCESS-TOKEN-SECRET-xyz', adAccountId: 'act_9876543210', pageId: '55566677788',
};
const request: CampaignPublishRequest = {
  campaignId: 'c1', name: 'Test', objective: 'sales', dailyBudgetAed: 100, totalBudgetCapAed: 1000, startDate: '2026-11-01', endDate: '2026-11-10', productName: 'Mug',
  adSets: [], creatives: [], idempotencyKey: 'k1',
};
const everyAction = (p: MetaMarketingProvider) => [
  () => p.activateCampaign(request), () => p.pauseCampaign('x', 'k'), () => p.resumeCampaign('x', 'k'), () => p.completeCampaign('x', 'k'),
];

describe('MockMarketingProvider (demo mode)', () => {
  it('only simulates: it never reports a live result and records calls in memory', async () => {
    const p = new MockMarketingProvider();
    const r = await p.activateCampaign(request);
    expect(r.delivery).toBe('simulated');
    expect(r.externalId).toMatch(/^mock-campaign-/);
    expect(p.mode).toBe('mock');
    expect(p.calls).toHaveLength(1);
  });
  it('a repeated activation with the same key returns the same simulated campaign', async () => {
    const p = new MockMarketingProvider();
    const a = await p.activateCampaign(request);
    const b = await p.activateCampaign(request);
    expect(b).toEqual(a);
    expect(p.calls.filter((c) => c.action === 'activate')).toHaveLength(1);
    expect((await p.activateCampaign({ ...request, idempotencyKey: 'k2' })).externalId).not.toBe(a.externalId);
  });
  it('can simulate an outage once', async () => {
    const p = new MockMarketingProvider();
    p.failNext = true;
    await expect(p.activateCampaign(request)).rejects.toMatchObject({ code: 'unavailable' });
    await expect(p.activateCampaign(request)).resolves.toBeDefined();
  });
});

describe('MetaMarketingProvider fails closed', () => {
  it('without credentials every action is refused as not configured and names the missing settings', async () => {
    for (const run of everyAction(new MetaMarketingProvider(null))) {
      const err = await run().then(() => null, (e) => e as MarketingProviderError);
      expect(err).toBeInstanceOf(MarketingProviderError);
      expect(err!.code).toBe('not_configured');
      for (const c of META_REQUIRED_CREDENTIALS) expect(err!.message).toContain(c.env);
    }
  });

  it('with partial credentials it still refuses and lists only what is missing', async () => {
    const err = await new MetaMarketingProvider({ appId: SECRETS.appId, accessToken: SECRETS.accessToken }).activateCampaign(request)
      .then(() => { throw new Error('a live activation must never succeed'); }, (e) => e as MarketingProviderError);
    expect(err.code).toBe('not_configured');
    expect(err.message).toContain('META_APP_SECRET');
    expect(err.message).toContain('META_AD_ACCOUNT_ID');
    expect(err.message).not.toContain('META_ACCESS_TOKEN');
  });

  it('with every credential it STILL refuses (not enabled): a live success is impossible in this build', async () => {
    const p = new MetaMarketingProvider(SECRETS);
    expect(missingMetaCredentials(SECRETS)).toEqual([]);
    for (const run of everyAction(p)) {
      const outcome = await run().then((v) => ({ resolved: v }), (e) => ({ error: e as MarketingProviderError }));
      expect('resolved' in outcome).toBe(false);
      expect((outcome as { error: MarketingProviderError }).error.code).toBe('not_enabled');
      expect((outcome as { error: MarketingProviderError }).error.message).toContain('Nothing was sent and no money was spent');
    }
  });

  it('never exposes credentials in errors, JSON, strings or logs', async () => {
    const p = new MetaMarketingProvider(SECRETS);
    const messages: string[] = [];
    for (const run of everyAction(p)) messages.push(await run().then(() => '', (e) => (e as Error).message));
    const everything = [...messages, JSON.stringify(p), String(p), `${p}`, JSON.stringify({ provider: p }), p.redact(`token=${SECRETS.accessToken} secret=${SECRETS.appSecret} account ${SECRETS.adAccountId}`)].join('\n');
    for (const secret of Object.values(SECRETS)) expect(everything).not.toContain(secret);
    expect(JSON.parse(JSON.stringify(p))).toEqual({ name: 'meta', mode: 'live', configured: true });
  });
});

describe('registry and redaction helpers', () => {
  it('uses the mock unless the workspace integration is live, and then the refusing adapter', () => {
    const reg = new MarketingProviderRegistry();
    for (const mode of ['mock', undefined, 'disabled']) expect(reg.forMode(mode)).toBe(reg.mock);
    expect(reg.forMode('live').name).toBe('meta');
    expect(reg.forMode('live')).not.toBe(reg.mock);
    expect(reg.metaStatus().missing).toEqual(META_REQUIRED_CREDENTIALS.map((c) => c.env));
    expect(new MarketingProviderRegistry(undefined, SECRETS).metaStatus().missing).toEqual([]);
    expect(JSON.stringify(new MarketingProviderRegistry(undefined, SECRETS).metaStatus())).not.toContain(SECRETS.accessToken);
  });

  it('redactString removes known secrets but leaves ordinary text alone', () => {
    expect(redactString('failed with abcdef-secret-1234 for user', ['abcdef-secret-1234'])).toBe('failed with [redacted] for user');
    expect(redactString('short', ['sh'])).toBe('short'); // very short values are ignored
    expect(redactString('nothing to hide', [undefined, null, ''])).toBe('nothing to hide');
  });

  it('redactDeep hides secret-looking keys and known values at any depth', () => {
    const out = redactDeep({ user: 'sara', accessToken: 'abc', nested: { api_key: 'k', note: 'contains hunter2-secret here', list: [{ password: 'p' }] } }, ['hunter2-secret']);
    expect(out).toEqual({ user: 'sara', accessToken: '[redacted]', nested: { api_key: '[redacted]', note: 'contains [redacted] here', list: [{ password: '[redacted]' }] } });
  });
});

describe('through the API: demo mode can never publish or spend', () => {
  let t: TestCtx;
  let tokenOwner: string;
  beforeAll(async () => { t = await createTestCtx(); tokenOwner = await t.login('owner@nexa.demo'); });
  afterAll(() => t.close());

  it('provider status says demo mode, lists what is needed to go live (names only) and that this build cannot publish', async () => {
    const res = (await t.app.inject({ method: 'GET', url: `/api/w/${t.seed.workspaces.demo}/marketing/provider`, headers: t.auth(tokenOwner) })).json();
    expect(res).toMatchObject({ mode: 'mock', demoMode: true, live: { ready: false, enabledInThisBuild: false } });
    expect(res.live.missingCredentials).toEqual(['META_APP_ID', 'META_APP_SECRET', 'META_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID', 'META_PAGE_ID']);
    expect(res.live.required[0]).toHaveProperty('what');
  });

  it('even with every credential configured and the workspace set to live, activation is refused and no secret appears in the response', async () => {
    const ws = t.seed.workspaces.demo;
    const db = createPool(t.config.DATABASE_URL);
    const app = await buildApp({ config: { ...t.config, META_APP_ID: SECRETS.appId, META_APP_SECRET: SECRETS.appSecret, META_ACCESS_TOKEN: SECRETS.accessToken, META_AD_ACCOUNT_ID: SECRETS.adAccountId, META_PAGE_ID: SECRETS.pageId }, db });
    try {
      await app.ready();
      const login = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@nexa.demo', password: PASSWORD } })).json().token as string;
      const h = { authorization: `Bearer ${login}` };
      const product = (await db.query("SELECT id, selling_price_aed FROM products WHERE workspace_id = $1 AND sku = 'NX-LED-001'", [ws])).rows[0];
      const day = (n: number) => new Date(Date.now() + 4 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);
      const created = (await app.inject({ method: 'POST', url: `/api/w/${ws}/campaigns`, headers: h, payload: {
        name: 'Live safety', objective: 'sales', productId: product.id, dailyBudgetAed: 100, totalBudgetCapAed: 1000, startDate: day(1), endDate: day(10),
        audience: { name: 'Aud' }, creatives: [{ name: 'c', headline: 'Rechargeable LED Desk Lamp', primaryText: `Rechargeable LED Desk Lamp for AED ${product.selling_price_aed.toFixed(2)} (VAT included).` }],
      } })).json();
      const id = created.campaign.id as string;
      await app.inject({ method: 'POST', url: `/api/w/${ws}/campaigns/${id}/submit`, headers: h });
      expect((await app.inject({ method: 'POST', url: `/api/w/${ws}/campaigns/${id}/approve`, headers: h, payload: { acknowledgeRisks: true } })).statusCode).toBe(200);
      await db.query("UPDATE integration_status SET mode = 'live' WHERE workspace_id = $1 AND provider = 'meta_ads'", [ws]);

      const res = await app.inject({ method: 'POST', url: `/api/w/${ws}/campaigns/${id}/activate`, headers: h });
      expect(res.statusCode).toBe(502);
      expect(res.json().message).toContain('not enabled');
      for (const secret of Object.values(SECRETS)) expect(res.body).not.toContain(secret);
      const status = (await app.inject({ method: 'GET', url: `/api/w/${ws}/marketing/provider`, headers: h })).body;
      for (const secret of Object.values(SECRETS)) expect(status).not.toContain(secret);
      expect(JSON.parse(status).live.missingCredentials).toEqual([]);
      const row = (await db.query('SELECT status, provider, external_id FROM campaigns WHERE id = $1', [id])).rows[0];
      expect(row).toEqual({ status: 'approved', provider: 'mock', external_id: null });
      const events = JSON.stringify((await db.query('SELECT metadata FROM audit_events WHERE entity_id = $1', [id])).rows);
      for (const secret of Object.values(SECRETS)) expect(events).not.toContain(secret);
    } finally {
      await db.query("UPDATE integration_status SET mode = 'mock' WHERE workspace_id = $1 AND provider = 'meta_ads'", [ws]);
      await app.close();
      await db.end();
    }
  });
});
