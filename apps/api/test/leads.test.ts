import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string, other: string;
let ws: string, otherWs: string;
let viewerId: string, otherOwnerId: string, ownerId: string;

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  other = await t.login('owner@other.demo');
  ws = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;
  ownerId = t.seed.users.owner.id;
  viewerId = t.seed.users.viewer.id;
  otherOwnerId = t.seed.users.otherOwner.id;
});
afterAll(() => t.close());

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown) =>
  t.app.inject({ method, url, headers: t.auth(token), payload: payload as object | undefined });
const mk = (body: Record<string, unknown>, token = owner, workspace = ws) => call('POST', `/api/w/${workspace}/leads`, token, body);

describe('lead capture', () => {
  it('stores the raw phone, a normalised phone, a lowercase email, source and consent', async () => {
    const res = await mk({ name: 'Sara Ahmed', phone: '050 111 2233', email: 'Sara.Ahmed@Example.com', source: 'website_form', sourceDetail: 'Spring landing page', consentStatus: 'granted', consentNote: 'Ticked the opt-in box' });
    expect(res.statusCode).toBe(201);
    const lead = res.json();
    expect(lead).toMatchObject({ name: 'Sara Ahmed', phone: '050 111 2233', phoneNormalized: '+971501112233', email: 'Sara.Ahmed@Example.com', source: 'website_form', consentStatus: 'granted', stage: 'new' });
    expect(lead.consentUpdatedAt).toBeTruthy();
    const row = (await t.db.query('SELECT email_norm, created_by FROM leads WHERE id = $1', [lead.id])).rows[0];
    expect(row).toEqual({ email_norm: 'sara.ahmed@example.com', created_by: ownerId });
  });

  it('defaults to manual source and unknown consent (never assumes opt-in)', async () => {
    const lead = (await mk({ name: 'Default Dan', email: 'dan@example.com' })).json();
    expect(lead).toMatchObject({ source: 'manual', consentStatus: 'unknown', consentUpdatedAt: null });
  });

  it('needs a phone or an email, and rejects invalid values with field messages', async () => {
    const none = await mk({ name: 'No Contact' });
    expect(none.statusCode).toBe(400);
    expect(none.json().issues[0].message).toContain('phone number or an email');
    const badPhone = await mk({ name: 'X', phone: 'abc' });
    expect(badPhone.json().issues).toEqual([expect.objectContaining({ path: 'phone' })]);
    const badEmail = await mk({ name: 'X', email: 'not-an-email' });
    expect(badEmail.json().issues).toEqual([expect.objectContaining({ path: 'email' })]);
    expect((await mk({ name: 'X', email: 'x@example.com', source: 'carrier-pigeon' })).statusCode).toBe(400);
    expect((await mk({ name: '', email: 'x@example.com' })).statusCode).toBe(400);
  });

  it('rejects an assignee who is not a member and a product from another workspace', async () => {
    expect((await mk({ name: 'A', email: 'a1@example.com', assignedTo: otherOwnerId })).statusCode).toBe(400);
    const otherProduct = (await t.db.query('SELECT id FROM products WHERE workspace_id = $1', [otherWs])).rows[0].id;
    expect((await mk({ name: 'A', email: 'a2@example.com', productInterestId: otherProduct })).statusCode).toBe(400);
    const ok = await mk({ name: 'A', email: 'a3@example.com', assignedTo: viewerId });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().assignedName).toBe('Demo Viewer');
  });

  it('writes an audit event with the source and consent', async () => {
    const { rows } = await t.db.query("SELECT metadata FROM audit_events WHERE action = 'lead.created' ORDER BY id DESC LIMIT 1");
    expect(rows[0].metadata).toMatchObject({ source: expect.any(String), consent: expect.any(String) });
  });
});

describe('duplicate detection by phone and email', () => {
  let a: { id: string }, b: { id: string };
  beforeAll(async () => {
    a = (await mk({ name: 'Lead A', phone: '+971 55 900 0001' })).json();
    b = (await mk({ name: 'Lead B', email: 'lead.b@example.com' })).json();
  });

  it('blocks the same phone written in any format with a 409 that names the existing lead', async () => {
    for (const phone of ['0559000001', '055 900 0001', '00971559000001', '971559000001', '559000001']) {
      const res = await mk({ name: 'Copy', phone });
      expect(res.statusCode, phone).toBe(409);
      expect(res.json().error).toBe('duplicate_lead');
      expect(res.json().details.duplicates).toEqual([{ id: a.id, name: 'Lead A', stage: 'new', matchedOn: ['phone'] }]);
    }
  });

  it('blocks the same email regardless of case or spaces', async () => {
    const res = await mk({ name: 'Copy', email: '  LEAD.B@Example.COM ' });
    expect(res.statusCode).toBe(409);
    expect(res.json().details.duplicates[0]).toMatchObject({ id: b.id, matchedOn: ['email'] });
  });

  it('reports every matching lead when the phone and the email belong to different leads', async () => {
    const res = await mk({ name: 'Both', phone: '0559000001', email: 'lead.b@example.com' });
    expect(res.statusCode).toBe(409);
    expect(res.json().details.duplicates.map((d: { id: string }) => d.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('allows the same phone and email in a different workspace', async () => {
    const res = await mk({ name: 'Other Client Lead', phone: '0559000001', email: 'lead.b@example.com' }, other, otherWs);
    expect(res.statusCode).toBe(201);
  });

  it('exposes a duplicate check for the form, and can exclude the lead being edited', async () => {
    const hit = await call('GET', `/api/w/${ws}/leads/duplicates?phone=${encodeURIComponent('050 000 0000')}&email=lead.b@example.com`, owner);
    expect(hit.json().duplicates).toEqual([expect.objectContaining({ id: b.id, matchedOn: ['email'] })]);
    const self = await call('GET', `/api/w/${ws}/leads/duplicates?email=lead.b@example.com&excludeId=${b.id}`, owner);
    expect(self.json().duplicates).toEqual([]);
    expect((await call('GET', `/api/w/${ws}/leads/duplicates?phone=abc`, owner)).statusCode).toBe(400);
    // The check never leaks the other workspace's lead.
    const otherCheck = await call('GET', `/api/w/${otherWs}/leads/duplicates?phone=0559000001`, other);
    expect(otherCheck.json().duplicates).toHaveLength(1);
    expect(otherCheck.json().duplicates[0].name).toBe('Other Client Lead');
  });

  it('blocks editing a lead onto another lead\'s phone or email, but allows keeping its own', async () => {
    const own = await call('PATCH', `/api/w/${ws}/leads/${a.id}`, owner, { phone: '0559000001', name: 'Lead A renamed' });
    expect(own.statusCode).toBe(200);
    const clash = await call('PATCH', `/api/w/${ws}/leads/${a.id}`, owner, { email: 'lead.b@example.com' });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().details.duplicates[0].id).toBe(b.id);
    const clearAll = await call('PATCH', `/api/w/${ws}/leads/${b.id}`, owner, { email: null });
    expect(clearAll.statusCode).toBe(400); // lead B has no phone, so removing the email would leave no way to contact it
  });

  it('is enforced by the database as well', async () => {
    await expect(t.db.query(
      `INSERT INTO leads (workspace_id, name, phone_norm, source) VALUES ($1, 'Raw insert', '+971559000001', 'manual')`, [ws])).rejects.toThrow(/duplicate key/i);
    await expect(t.db.query(
      `INSERT INTO leads (workspace_id, name, email_norm, source) VALUES ($1, 'Raw insert', 'lead.b@example.com', 'manual')`, [ws])).rejects.toThrow(/duplicate key/i);
  });

  it('turns two simultaneous identical submissions into one lead and one clean 409 (never a 500)', async () => {
    const body = { name: 'Race', phone: '0558880000' };
    const results = await Promise.all([mk(body), mk(body), mk(body)]);
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409]);
    expect((await t.db.query("SELECT count(*)::int n FROM leads WHERE phone_norm = '+971558880000' AND workspace_id = $1", [ws])).rows[0].n).toBe(1);
  });
});

describe('consent, stages and assignment', () => {
  let id: string;
  beforeAll(async () => { id = (await mk({ name: 'Pipeline Pat', email: 'pat@example.com' })).json().id; });

  it('changing consent records the time and an audit event; withdrawing is allowed', async () => {
    const res = await call('PATCH', `/api/w/${ws}/leads/${id}`, owner, { consentStatus: 'granted', consentNote: 'Replied YES on WhatsApp' });
    expect(res.json()).toMatchObject({ consentStatus: 'granted', consentNote: 'Replied YES on WhatsApp' });
    expect(res.json().consentUpdatedAt).toBeTruthy();
    await call('PATCH', `/api/w/${ws}/leads/${id}`, owner, { consentStatus: 'withdrawn' });
    const hist = (await call('GET', `/api/w/${ws}/leads/${id}/history`, owner)).json().events;
    const changes = hist.filter((e: { action: string }) => e.action === 'lead.consent_changed').map((e: { metadata: { from: string; to: string } }) => `${e.metadata.from}>${e.metadata.to}`);
    expect(changes).toEqual(['granted>withdrawn', 'unknown>granted']);
    expect(hist[0].actor).toBe('Demo Owner');
  });

  it('moves through the pipeline, requires a reason for lost, and clears it when reopened', async () => {
    const url = `/api/w/${ws}/leads/${id}/stage`;
    expect((await call('POST', url, owner, { stage: 'contacted' })).json().stage).toBe('contacted');
    expect((await call('POST', url, owner, { stage: 'qualified' })).json().stage).toBe('qualified');
    expect((await call('POST', url, owner, { stage: 'lost' })).statusCode).toBe(400);
    expect((await call('POST', url, owner, { stage: 'nonsense' })).statusCode).toBe(400);
    const lost = (await call('POST', url, owner, { stage: 'lost', lostReason: 'Bought elsewhere' })).json();
    expect(lost).toMatchObject({ stage: 'lost', lostReason: 'Bought elsewhere' });
    const reopened = (await call('POST', url, owner, { stage: 'contacted' })).json();
    expect(reopened).toMatchObject({ stage: 'contacted', lostReason: null });
    const hist = (await call('GET', `/api/w/${ws}/leads/${id}/history`, owner)).json().events.filter((e: { action: string }) => e.action === 'lead.stage_changed');
    expect(hist.map((e: { metadata: { to: string } }) => e.metadata.to)).toEqual(['contacted', 'lost', 'qualified', 'contacted']);
    expect(hist[1].metadata).toMatchObject({ from: 'qualified', to: 'lost', reason: 'Bought elsewhere' });
  });

  it('assigns to a member, unassigns, and rejects non-members', async () => {
    const url = `/api/w/${ws}/leads/${id}/assign`;
    expect((await call('POST', url, owner, { userId: viewerId })).json().assignedName).toBe('Demo Viewer');
    expect((await call('POST', url, owner, { userId: null })).json().assignedTo).toBeNull();
    expect((await call('POST', url, owner, { userId: otherOwnerId })).statusCode).toBe(400);
    expect((await call('POST', url, owner, { userId: 'nope' })).statusCode).toBe(400);
    await expect(t.db.query('UPDATE leads SET assigned_to = $1 WHERE id = $2', [otherOwnerId, id])).rejects.toThrow(/foreign key/i);
  });
});

describe('notes, tasks and follow-ups', () => {
  let id: string;
  beforeAll(async () => { id = (await mk({ name: 'Task Tina', email: 'tina@example.com' })).json().id; });
  const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

  it('adds notes with the author and shows them newest first', async () => {
    await call('POST', `/api/w/${ws}/leads/${id}/notes`, owner, { body: 'First call: wants a desk lamp' });
    await call('POST', `/api/w/${ws}/leads/${id}/notes`, owner, { body: 'Second call: confirmed budget' });
    const detail = (await call('GET', `/api/w/${ws}/leads/${id}`, owner)).json();
    expect(detail.notes.map((n: { body: string }) => n.body)).toEqual(['Second call: confirmed budget', 'First call: wants a desk lamp']);
    expect(detail.notes[0].author).toBe('Demo Owner');
    expect((await call('POST', `/api/w/${ws}/leads/${id}/notes`, owner, { body: '   ' })).statusCode).toBe(400);
  });

  it('a follow-up needs a due time; a plain task does not', async () => {
    const url = `/api/w/${ws}/leads/${id}/tasks`;
    expect((await call('POST', url, owner, { title: 'Call back' })).statusCode).toBe(400);
    expect((await call('POST', url, owner, { title: 'Send catalogue', kind: 'task' })).statusCode).toBe(201);
    expect((await call('POST', url, owner, { title: 'Call back', dueAt: soon(2) })).statusCode).toBe(201);
    expect((await call('POST', url, owner, { title: 'Bad date', dueAt: 'tomorrow' })).statusCode).toBe(400);
    expect((await call('POST', url, owner, { title: 'Wrong assignee', dueAt: soon(2), assignedTo: otherOwnerId })).statusCode).toBe(400);
  });

  it('flags overdue follow-ups, completes them, and re-arms the reminder when rescheduled', async () => {
    const created = (await call('POST', `/api/w/${ws}/leads/${id}/tasks`, owner, { title: 'Overdue call', dueAt: soon(-3) })).json();
    let open = (await call('GET', `/api/w/${ws}/tasks`, owner)).json().tasks;
    expect(open.find((x: { id: string }) => x.id === created.id)).toMatchObject({ overdue: true, status: 'open', leadName: 'Task Tina' });

    await t.db.query('UPDATE lead_tasks SET reminder_sent_at = now() WHERE id = $1', [created.id]);
    const moved = await call('PATCH', `/api/w/${ws}/tasks/${created.id}`, owner, { dueAt: soon(5) });
    expect(moved.json()).toMatchObject({ overdue: false, reminderSentAt: null });

    const done = await call('PATCH', `/api/w/${ws}/tasks/${created.id}`, owner, { status: 'done' });
    expect(done.json().completedAt).toBeTruthy();
    open = (await call('GET', `/api/w/${ws}/tasks`, owner)).json().tasks;
    expect(open.some((x: { id: string }) => x.id === created.id)).toBe(false);
    const closed = (await call('GET', `/api/w/${ws}/tasks?status=done`, owner)).json().tasks;
    expect(closed.some((x: { id: string }) => x.id === created.id)).toBe(true);
    expect((await call('PATCH', `/api/w/${ws}/tasks/${created.id}`, owner, {})).statusCode).toBe(400);
  });

  it('cannot remove the due time of a follow-up', async () => {
    const f = (await call('POST', `/api/w/${ws}/leads/${id}/tasks`, owner, { title: 'Keep due', dueAt: soon(4) })).json();
    expect((await call('PATCH', `/api/w/${ws}/tasks/${f.id}`, owner, { dueAt: null })).statusCode).toBe(400);
  });
});

describe('listing and filtering', () => {
  it('filters by stage, source, assignee and text; % in a search is literal', async () => {
    await mk({ name: 'Filter Fay', email: 'fay@example.com', source: 'referral', assignedTo: ownerId });
    const q = async (qs: string) => (await call('GET', `/api/w/${ws}/leads?${qs}`, owner)).json().leads as { name: string; source: string; stage: string }[];
    expect((await q('source=referral')).every((l) => l.source === 'referral')).toBe(true);
    expect((await q('source=referral')).some((l) => l.name === 'Filter Fay')).toBe(true);
    expect((await q('assignee=me')).some((l) => l.name === 'Filter Fay')).toBe(true);
    expect((await q('assignee=unassigned')).some((l) => l.name === 'Filter Fay')).toBe(false);
    expect((await q('q=filter fa')).map((l) => l.name)).toEqual(['Filter Fay']);
    expect((await q('q=%25')).length).toBe(0);
    expect((await q('stage=lost')).every((l) => l.stage === 'lost')).toBe(true);
    expect((await call('GET', `/api/w/${ws}/leads?stage=bogus`, owner)).statusCode).toBe(400);
  });
});

describe('workspace isolation', () => {
  let leadId: string, taskId: string;
  beforeAll(async () => {
    leadId = (await mk({ name: 'Isolated Ivy', email: 'ivy@example.com' })).json().id;
    taskId = (await call('POST', `/api/w/${ws}/leads/${leadId}/tasks`, owner, { title: 'Private', dueAt: new Date(Date.now() + 3_600_000).toISOString() })).json().id;
  });

  it('another client cannot see, change or act on this lead through any route', async () => {
    const attempts: [string, 'GET' | 'POST' | 'PATCH', string, unknown?][] = [
      ['own path', 'GET', `/api/w/${otherWs}/leads/${leadId}`],
      ['history', 'GET', `/api/w/${otherWs}/leads/${leadId}/history`],
      ['patch', 'PATCH', `/api/w/${otherWs}/leads/${leadId}`, { name: 'Hacked' }],
      ['stage', 'POST', `/api/w/${otherWs}/leads/${leadId}/stage`, { stage: 'won' }],
      ['assign', 'POST', `/api/w/${otherWs}/leads/${leadId}/assign`, { userId: otherOwnerId }],
      ['note', 'POST', `/api/w/${otherWs}/leads/${leadId}/notes`, { body: 'x' }],
      ['task', 'POST', `/api/w/${otherWs}/leads/${leadId}/tasks`, { title: 'x', kind: 'task' }],
      ['task patch', 'PATCH', `/api/w/${otherWs}/tasks/${taskId}`, { status: 'done' }],
      ['demo path', 'GET', `/api/w/${ws}/leads/${leadId}`],
      ['demo list', 'GET', `/api/w/${ws}/leads`],
      ['demo tasks', 'GET', `/api/w/${ws}/tasks`],
      ['demo members', 'GET', `/api/w/${ws}/members`],
    ];
    for (const [name, method, url, body] of attempts) {
      const res = await call(method, url, other, body);
      expect(res.statusCode, name).toBe(404);
    }
    const stillOpen = (await t.db.query("SELECT status FROM lead_tasks WHERE id = $1", [taskId])).rows[0].status;
    expect(stillOpen).toBe('open');
    expect((await t.db.query('SELECT name, stage FROM leads WHERE id = $1', [leadId])).rows[0]).toEqual({ name: 'Isolated Ivy', stage: 'new' });
  });

  it('each client lists only its own leads, tasks and members', async () => {
    const mine = (await call('GET', `/api/w/${otherWs}/leads`, other)).json().leads;
    expect(mine.map((l: { name: string }) => l.name)).toEqual(['Other Client Lead']);
    expect((await call('GET', `/api/w/${otherWs}/tasks`, other)).json().tasks).toEqual([]);
    expect((await call('GET', `/api/w/${otherWs}/members`, other)).json().members.map((m: { displayName: string }) => m.displayName)).toEqual(['Other Client Owner']);
  });

  it('the database blocks cross-workspace links for notes, tasks and leads', async () => {
    await expect(t.db.query("INSERT INTO lead_notes (workspace_id, lead_id, body) VALUES ($1, $2, 'x')", [otherWs, leadId])).rejects.toThrow(/foreign key/i);
    await expect(t.db.query("INSERT INTO lead_tasks (workspace_id, lead_id, title, kind) VALUES ($1, $2, 'x', 'task')", [otherWs, leadId])).rejects.toThrow(/foreign key/i);
    const demoProduct = (await t.db.query('SELECT id FROM products WHERE workspace_id = $1 LIMIT 1', [ws])).rows[0].id;
    await expect(t.db.query("INSERT INTO leads (workspace_id, name, email_norm, source, product_interest_id) VALUES ($1, 'x', 'x@x.com', 'manual', $2)", [otherWs, demoProduct])).rejects.toThrow(/foreign key/i);
  });
});

describe('permissions', () => {
  it('a viewer can read leads, tasks, members and history but cannot change anything', async () => {
    const leadId = (await mk({ name: 'Viewer Test', email: 'vt@example.com' })).json().id;
    for (const url of [`/api/w/${ws}/leads`, `/api/w/${ws}/leads/${leadId}`, `/api/w/${ws}/leads/${leadId}/history`, `/api/w/${ws}/tasks`, `/api/w/${ws}/members`, `/api/w/${ws}/crm/summary`]) {
      expect((await call('GET', url, viewer)).statusCode, url).toBe(200);
    }
    const writes: [string, 'POST' | 'PATCH', unknown][] = [
      [`/api/w/${ws}/leads`, 'POST', { name: 'V', email: 'v@example.com' }],
      [`/api/w/${ws}/leads/${leadId}`, 'PATCH', { name: 'V' }],
      [`/api/w/${ws}/leads/${leadId}/stage`, 'POST', { stage: 'won' }],
      [`/api/w/${ws}/leads/${leadId}/assign`, 'POST', { userId: viewerId }],
      [`/api/w/${ws}/leads/${leadId}/notes`, 'POST', { body: 'x' }],
      [`/api/w/${ws}/leads/${leadId}/tasks`, 'POST', { title: 'x', kind: 'task' }],
    ];
    for (const [url, method, body] of writes) expect((await call(method, url, viewer, body)).statusCode, url).toBe(403);
  });

  it('requires authentication', async () => {
    expect((await t.app.inject({ method: 'GET', url: `/api/w/${ws}/leads` })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: `/api/w/${ws}/leads`, payload: {} })).statusCode).toBe(401);
  });
});
