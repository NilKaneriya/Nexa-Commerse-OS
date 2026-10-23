import { analyzeClaims } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedMarketingDemo } from '../src/db/seedMarketing.js';
import { migrate } from '../src/db/migrate.js';
import { refreshCampaignMetrics } from '../src/services/marketingMetrics.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string;
let ws: string;
const api = (p: string) => `/api/w/${ws}${p}`;
const get = async (url: string, token = owner) => (await t.app.inject({ method: 'GET', url: api(url), headers: t.auth(token) })).json();

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  ws = t.seed.workspaces.demo;
  expect((await seedMarketingDemo(t.db, t.seed)).created).toBe(true);
});
afterAll(() => t.close());

describe('marketing demo data', () => {
  it('is idempotent', async () => {
    expect((await seedMarketingDemo(t.db, t.seed)).created).toBe(false);
    expect((await t.db.query('SELECT count(*)::int n FROM campaigns WHERE workspace_id = $1', [ws])).rows[0].n).toBe(4);
  });

  it('covers draft, pending approval, active and completed, and every name says demo', async () => {
    const { campaigns } = await get('/campaigns');
    expect(campaigns.map((c: { status: string }) => c.status).sort()).toEqual(['active', 'completed', 'draft', 'pending_approval']);
    for (const c of campaigns) {
      expect(c.name).toContain('(demo)');
      expect(c.demoMode).toBe(true);
      expect(c.provider).toBe('mock');
    }
  });

  it('nothing in the demo data claims to be live: mock provider ids only, every metric row simulated', async () => {
    const ids = (await t.db.query('SELECT external_id FROM campaigns WHERE external_id IS NOT NULL')).rows.map((r) => r.external_id as string);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toMatch(/^mock-campaign-/);
    expect((await t.db.query('SELECT DISTINCT source FROM campaign_daily_metrics')).rows).toEqual([{ source: 'simulated' }]);
    expect((await t.db.query('SELECT count(*)::int n FROM campaign_daily_metrics')).rows[0].n).toBeGreaterThan(20);
  });

  it('seeded creatives pass the same claim check that gates approval, against today\'s catalogue prices', async () => {
    const { campaigns } = await get('/campaigns');
    for (const c of campaigns) {
      const d = await get(`/campaigns/${c.id}`);
      for (const cr of d.creatives) expect(cr.claimsOk, `${c.name}: ${JSON.stringify(cr.claimIssues)}`).toBe(true);
      expect(analyzeClaims(`${d.creatives[0].headline} ${d.creatives[0].primaryText}`, { name: d.product.name, category: d.product.category, description: d.product.description, priceAed: d.product.priceAed }).ok).toBe(true);
    }
  });

  it('the active campaign carries a consumed approval bound to its version, with simulated spend within its cap', async () => {
    const { campaigns } = await get('/campaigns?status=active');
    const d = await get(`/campaigns/${campaigns[0].id}`);
    expect(d.approvals[0]).toMatchObject({ decision: 'consumed', campaignVersion: 1, decidedBy: 'Demo Owner', approvedDailyAed: 100, approvedCapAed: 1100 });
    expect(d.simulated.source).toBe('simulated');
    expect(d.simulated.spentAed).toBeGreaterThan(0);
    expect(d.simulated.spentAed).toBeLessThanOrEqual(1100);
    expect(d.statusHistory.map((e: { to: string }) => e.to)).toEqual(['active', 'approved', 'pending_approval', 'draft']);
    const r = await t.app.inject({ method: 'POST', url: api(`/campaigns/${campaigns[0].id}/pause`), headers: t.auth(owner), payload: {} });
    expect(r.statusCode).toBe(200); // the seeded campaign is a normal, fully functional campaign
    expect((await t.app.inject({ method: 'POST', url: api(`/campaigns/${campaigns[0].id}/resume`), headers: t.auth(owner) })).statusCode).toBe(200);
  });

  it('the pending campaign waits for an admin and shows up in the overview alerts and summary', async () => {
    const ov = await get('/overview');
    expect(ov.alerts.map((a: { message: string }) => a.message)).toContain('1 campaign(s) are waiting for approval');
    expect(ov.marketing.byStatus).toMatchObject({ active: 1, pending_approval: 1, draft: 1, completed: 1 });
    expect(ov.marketing.source).toBe('simulated');
    expect(ov.plannedModules.map((m: { key: string }) => m.key)).toEqual([]);
  });

  it('the first scheduled refresh keeps the seeded campaign consistent and raises a budget alert once', async () => {
    const r = await refreshCampaignMetrics({ db: t.db, providers: t.adsRegistry }, ws, new Date());
    expect(r.errors).toEqual([]);
    const rows = (await t.db.query("SELECT sum(spend_aed) s FROM campaign_daily_metrics WHERE campaign_id = (SELECT id FROM campaigns WHERE status = 'active')")).rows[0].s;
    expect(Number(rows)).toBeLessThanOrEqual(1100.005);
    const again = await refreshCampaignMetrics({ db: t.db, providers: t.adsRegistry }, ws, new Date());
    expect(again.alertsCreated).toBe(0);
  });

  it('the viewer can read the demo marketing data but cannot activate it', async () => {
    expect((await get('/marketing/report', viewer)).campaigns.length).toBeGreaterThan(0);
    const pending = (await get('/campaigns?status=pending_approval')).campaigns[0];
    expect((await t.app.inject({ method: 'POST', url: api(`/campaigns/${pending.id}/approve`), headers: t.auth(viewer), payload: {} })).statusCode).toBe(403);
  });
});

describe('migration 005 is reversible', () => {
  it('rolls back cleanly, leaves earlier phases untouched, and re-applies', async () => {
    const downSql = await readFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/rollback/005_marketing.down.sql'), 'utf8');
    const count = async (table: string) => (await t.db.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n as number;
    const productsBefore = await count('products');
    const auditBefore = await count('audit_events');
    expect(await count('campaigns')).toBe(4);

    await t.db.query(downSql);
    const tables = (await t.db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")).rows.map((r) => r.table_name as string);
    for (const gone of ['campaigns', 'ad_sets', 'creatives', 'audiences', 'campaign_approvals', 'campaign_status_events', 'campaign_daily_metrics', 'workspace_marketing_settings']) expect(tables).not.toContain(gone);
    for (const kept of ['products', 'leads', 'conversations', 'notifications', 'workflow_runs']) expect(tables).toContain(kept);
    expect(await count('products')).toBe(productsBefore);
    expect(await count('audit_events')).toBe(auditBefore);
    expect((await t.db.query("SELECT name FROM schema_migrations WHERE name = '005_marketing.sql'")).rowCount).toBe(0);

    const applied = await migrate(t.db);
    expect(applied).toEqual(['005_marketing.sql']);
    expect(await count('campaigns')).toBe(0); // marketing data is gone after a rollback, as the script warns
    expect(await count('workspace_marketing_settings')).toBe(2); // defaults are re-created for every workspace
  });
});
