import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedCrmDemo } from '../src/db/seedCrm.js';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string;
let ws: string;

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  ws = t.seed.workspaces.demo;
  expect((await seedCrmDemo(t.db, t.seed)).created).toBe(true);
});
afterAll(() => t.close());

const call = (method: 'GET' | 'POST', url: string, payload?: unknown) => t.app.inject({ method, url: `/api/w/${ws}${url}`, headers: t.auth(owner), payload: payload as object | undefined });
const convByName = async (name: string) => (await call('GET', '/conversations?status=all')).json().conversations.find((c: { customerName: string }) => c.customerName === name);

describe('CRM demo data', () => {
  it('is idempotent', async () => {
    expect((await seedCrmDemo(t.db, t.seed)).created).toBe(false);
    expect((await t.db.query('SELECT count(*)::int n FROM leads WHERE workspace_id = $1', [ws])).rows[0].n).toBe(7);
  });

  it('covers every pipeline stage that matters, each consent state and several sources', async () => {
    const leads = (await call('GET', '/leads')).json().leads as { stage: string; consentStatus: string; source: string }[];
    expect(new Set(leads.map((l) => l.consentStatus))).toEqual(new Set(['unknown', 'requested', 'granted', 'withdrawn']));
    expect(new Set(leads.map((l) => l.stage))).toEqual(new Set(['new', 'contacted', 'qualified', 'proposal', 'lost']));
    expect(new Set(leads.map((l) => l.source)).size).toBeGreaterThanOrEqual(5);
  });

  it('allows the same phone in another workspace but blocks it inside this one', async () => {
    const other = (await t.db.query("SELECT count(*)::int n FROM leads WHERE workspace_id = $1 AND phone_norm = '+971501110001'", [t.seed.workspaces.other])).rows[0].n;
    expect(other).toBe(1);
    const dup = await call('POST', '/leads', { name: 'Copy of Sara', phone: '0501110001' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().details.duplicates[0].name).toBe('Sara Al Mansoori');
  });

  it('has overdue and upcoming follow-ups and conversations that need a person', async () => {
    const s = (await call('GET', '/crm/summary')).json();
    expect(s.followUpsOverdue).toBe(2);
    expect(s.followUpsNext24h).toBe(2);
    expect(s.needsHuman).toBe(1);
    expect(s.openConversations).toBe(5);
  });

  it('shows the CRM numbers and alerts on the overview, and no longer lists leads or inbox as "not built"', async () => {
    const ov = (await call('GET', '/overview')).json();
    expect(ov.crm.total).toBe(7);
    expect(ov.alerts.map((a: { message: string }) => a.message)).toEqual(expect.arrayContaining(['2 follow-up(s) are overdue', '1 conversation(s) need a person to reply']));
    expect(ov.alerts.find((a: { message: string }) => a.message.includes('overdue')).href).toBe('/follow-ups');
    expect(ov.plannedModules.map((m: { key: string }) => m.key)).toEqual([]);
  });

  it('Sara\'s price question gets a draft with the real lamp price from the database', async () => {
    const c = await convByName('Sara Al Mansoori');
    expect(c.leadName).toBe('Sara Al Mansoori');
    const price = (await t.db.query("SELECT selling_price_aed FROM products WHERE workspace_id = $1 AND sku = 'NX-LED-001'", [ws])).rows[0].selling_price_aed as number;
    const draft = (await call('POST', `/conversations/${c.id}/draft`)).json();
    expect(draft.body).toContain(`AED ${price.toFixed(2)}`);
    const sent = await call('POST', `/drafts/${draft.id}/approve`, {});
    expect(sent.statusCode).toBe(200);
    expect(sent.json().delivery).toBe('simulated');
  });

  it('Omar is already waiting for a person; asking for a draft produces a holding reply with no facts', async () => {
    const c = await convByName('Omar Khalid');
    expect(c).toMatchObject({ status: 'needs_human', handler: 'human', assignedTo: null });
    const draft = (await call('POST', `/conversations/${c.id}/draft`)).json();
    expect(draft).toMatchObject({ requiresHuman: true, grounding: [] });
  });

  it('John opted out: nothing can be sent to him', async () => {
    const c = await convByName('John Miller');
    const res = await call('POST', `/conversations/${c.id}/messages`, { text: 'Hello John' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('consent_withdrawn');
  });

  it('the unknown visitor can be turned into a lead, with consent left unknown', async () => {
    const c = await convByName('Unknown Visitor');
    expect(c.leadId).toBeNull();
    const res = (await call('POST', `/conversations/${c.id}/lead`)).json();
    expect(res).toMatchObject({ linked: false, lead: { source: 'whatsapp', consentStatus: 'unknown' } });
  });

  it('all seeded messages are marked as simulated or received, never as really sent', async () => {
    const { rows } = await t.db.query("SELECT DISTINCT delivery FROM messages WHERE workspace_id = $1 ORDER BY 1", [ws]);
    expect(rows.map((r) => r.delivery).sort()).toEqual(['received', 'simulated']);
  });
});
