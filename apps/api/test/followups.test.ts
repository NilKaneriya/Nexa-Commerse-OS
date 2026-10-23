import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completeFollowUpRun, followUpBucket, startFollowUpReminders } from '../src/services/followups.js';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string, other: string, admin: string;
let ws: string, otherWs: string;
let ownerId: string, viewerId: string, adminId: string, otherOwnerId: string;
let n = 0;
const SCHED = { 'x-scheduler-key': 's'.repeat(30) };
// A virtual clock: every call returns a time one bucket (20 minutes) later, starting tomorrow, so each tick gets
// its own 15-minute run key. Tasks created "in the past" are always due by then.
let virtualNow = Date.now() + 24 * 3_600_000;
const clock = () => new Date((virtualNow += 20 * 60_000));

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
  adminId = (await t.addMember('admin@nexa.demo', 'admin')).id;
  admin = await t.login('admin@nexa.demo');
});
afterAll(() => t.close());

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({ method, url, headers: { ...t.auth(token), ...headers }, payload: payload as object | undefined });
const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const deps = () => ({ db: t.db, tokenSecret: t.config.N8N_SERVICE_KEY, apiBaseUrl: t.config.API_PUBLIC_URL });

async function lead(workspace = ws, token = owner, extra: Record<string, unknown> = {}) {
  const res = await call('POST', `/api/w/${workspace}/leads`, token, { name: `Reminder Lead ${++n}`, email: `reminder${n}@example.com`, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
async function followUp(leadId: string, dueHours: number, extra: Record<string, unknown> = {}, workspace = ws, token = owner) {
  const res = await call('POST', `/api/w/${workspace}/leads/${leadId}/tasks`, token, { title: `Call ${++n}`, dueAt: hoursFromNow(dueHours), ...extra });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
const task = async (id: string) => (await t.db.query('SELECT status, reminder_sent_at, due_at FROM lead_tasks WHERE id = $1', [id])).rows[0];
const notes = async (taskId: string) => (await t.db.query('SELECT user_id, kind, title FROM notifications WHERE task_id = $1 ORDER BY user_id', [taskId])).rows;
/** One full tick at a given time: open runs, then run each callback the way n8n does. */
async function tick(now: Date) {
  const started = await startFollowUpReminders(deps(), now);
  const done = [];
  for (const r of started.runs) done.push(await completeFollowUpRun(t.db, t.config.N8N_SERVICE_KEY, r.runId, r.runToken, undefined, now));
  return { started, done };
}
/** Marks everything currently due as handled so each test starts from a clean slate. */
const clearDue = () => t.db.query("UPDATE lead_tasks SET status = 'cancelled' WHERE status = 'open'");

describe('followUpBucket', () => {
  it('groups time into 15-minute buckets in Dubai time (UTC+4)', () => {
    expect(followUpBucket(new Date('2026-10-22T12:07:00Z'))).toBe('2026-10-22T16:00');
    expect(followUpBucket(new Date('2026-10-22T12:14:59Z'))).toBe('2026-10-22T16:00');
    expect(followUpBucket(new Date('2026-10-22T12:15:00Z'))).toBe('2026-10-22T16:15');
    expect(followUpBucket(new Date('2026-10-22T19:59:00Z'))).toBe('2026-10-22T23:45');
    expect(followUpBucket(new Date('2026-10-22T20:00:00Z'))).toBe('2026-10-23T00:00');
  });
});

describe('opening runs', () => {
  it('requires the scheduler key', async () => {
    const url = '/api/service/schedules/follow-up-reminders/start';
    expect((await t.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url, headers: { 'x-scheduler-key': 'wrong-wrong-wrong-wrong-wrong-1' } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url, headers: { 'x-scheduler-key': 'y'.repeat(30) } })).statusCode).toBe(401); // run-token secret is not a scheduler key
    expect((await t.app.inject({ method: 'POST', url, headers: SCHED })).statusCode).toBe(200);
  });

  it('opens no run when nothing is due: future, done, cancelled, reminded and closed-lead follow-ups are ignored', async () => {
    await clearDue();
    const l = await lead();
    await followUp(l, 5); // in the future
    const done = await followUp(l, -2);
    await call('PATCH', `/api/w/${ws}/tasks/${done}`, owner, { status: 'done' });
    const cancelled = await followUp(l, -2);
    await call('PATCH', `/api/w/${ws}/tasks/${cancelled}`, owner, { status: 'cancelled' });
    const reminded = await followUp(l, -2);
    await t.db.query('UPDATE lead_tasks SET reminder_sent_at = now() WHERE id = $1', [reminded]);
    const lostLead = await lead();
    await followUp(lostLead, -3);
    await call('POST', `/api/w/${ws}/leads/${lostLead}/stage`, owner, { stage: 'lost', lostReason: 'Not interested' });

    const before = (await t.db.query('SELECT count(*)::int n FROM workflow_runs')).rows[0].n;
    const res = (await t.app.inject({ method: 'POST', url: '/api/service/schedules/follow-up-reminders/start', headers: SCHED })).json();
    expect(res.runs).toEqual([]);
    expect((await t.db.query('SELECT count(*)::int n FROM workflow_runs')).rows[0].n).toBe(before);
  });

  it('opens a run only for workspaces that have something due, bound to that workspace by a token', async () => {
    await clearDue();
    await followUp(await lead(), -1);
    const res = (await t.app.inject({ method: 'POST', url: '/api/service/schedules/follow-up-reminders/start', headers: SCHED })).json();
    expect(res.runs).toHaveLength(1);
    expect(res.runs[0].workspaceId).toBe(ws);
    expect(res.bucket).toMatch(/^followups-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    const run = (await t.db.query('SELECT workflow_key, triggered_by, status FROM workflow_runs WHERE id = $1', [res.runs[0].runId])).rows[0];
    expect(run).toEqual({ workflow_key: 'follow-up-reminders', triggered_by: 'schedule', status: 'running' });
    await clearDue();
    await t.db.query("UPDATE workflow_runs SET status = 'succeeded' WHERE workflow_key = 'follow-up-reminders'");
  });

  it('is idempotent within the same 15 minutes', async () => {
    await clearDue();
    await followUp(await lead(), -1);
    const now = new Date('2030-01-01T08:03:00Z');
    const a = await startFollowUpReminders(deps(), now);
    const b = await startFollowUpReminders(deps(), new Date('2030-01-01T08:09:00Z'));
    expect(a.runs).toHaveLength(1);
    expect(b.runs).toEqual([]);
    expect(b.alreadyDone).toEqual([{ workspaceId: ws, status: 'running' }]);
  });
});

describe('creating reminders', () => {
  it('notifies the assignee only, marks the follow-up as reminded, and records the run result', async () => {
    await clearDue();
    const l = await lead();
    const id = await followUp(l, -2, { assignedTo: viewerId, title: 'Call Sara about the lamp' });
    const { done } = await tick(clock());
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ status: 'succeeded', result: { reminded: 1, notifications: 1, errors: [] } });
    expect((await task(id)).reminder_sent_at).toBeTruthy();
    expect(await notes(id)).toEqual([{ user_id: viewerId, kind: 'follow_up_due', title: 'Follow-up due: Call Sara about the lamp' }]);

    const mine = (await call('GET', `/api/w/${ws}/notifications`, viewer)).json().notifications;
    expect(mine[0]).toMatchObject({ title: 'Follow-up due: Call Sara about the lamp', readAt: null, leadId: l });
    expect(mine[0].body).toContain('Dubai time');
    const owners = (await call('GET', `/api/w/${ws}/notifications`, owner)).json().notifications;
    expect(owners.some((x: { title: string }) => x.title.includes('Call Sara'))).toBe(false);
  });

  it('notifies owners and admins when the follow-up has no assignee', async () => {
    await clearDue();
    const l = await lead();
    const id = await followUp(l, -1, { assignedTo: null });
    await tick(clock());
    const recipients = (await notes(id)).map((r) => r.user_id).sort();
    expect(recipients).toEqual([ownerId, adminId].sort());
    expect(recipients).not.toContain(viewerId);
  });

  it('writes an audit event for the lead and never reminds twice, even if the callback or the tick repeats', async () => {
    await clearDue();
    const l = await lead();
    const id = await followUp(l, -1, { assignedTo: ownerId });
    const first = await startFollowUpReminders(deps(), clock());
    const r = first.runs[0]!;
    const a = await completeFollowUpRun(t.db, t.config.N8N_SERVICE_KEY, r.runId, r.runToken);
    const b = await completeFollowUpRun(t.db, t.config.N8N_SERVICE_KEY, r.runId, r.runToken); // n8n retried the call
    expect(b).toEqual(a);
    expect((await notes(id))).toHaveLength(1);
    // A later tick finds nothing due.
    const later = await startFollowUpReminders(deps(), clock());
    expect(later.runs).toEqual([]);
    const hist = (await call('GET', `/api/w/${ws}/leads/${l}/history`, owner)).json().events.map((e: { action: string; actor: string }) => `${e.action}:${e.actor}`);
    expect(hist).toContain('lead.follow_up_reminded:Automation');
  });

  it('a rescheduled follow-up earns a fresh reminder at the new time', async () => {
    await clearDue();
    const l = await lead();
    const id = await followUp(l, -1, { assignedTo: ownerId });
    await tick(clock());
    expect(await notes(id)).toHaveLength(1);
    await call('PATCH', `/api/w/${ws}/tasks/${id}`, owner, { dueAt: hoursFromNow(-0.5) });
    expect((await task(id)).reminder_sent_at).toBeNull();
    await tick(clock()); // a later bucket
    expect(await notes(id)).toHaveLength(2);
  });

  it('falls back to owners and admins when the assignee is no longer an active member', async () => {
    await clearDue();
    const l = await lead();
    const user = await t.addMember('leaver@nexa.demo', 'operator');
    const id = await followUp(l, -1, { assignedTo: user.id });
    await t.db.query('UPDATE users SET is_active = false WHERE id = $1', [user.id]);
    await tick(clock());
    const recipients = (await notes(id)).map((r) => r.user_id);
    expect(recipients).not.toContain(user.id);
    expect(recipients.length).toBeGreaterThan(0);
  });

  it('reminds about plain tasks with a due time too', async () => {
    await clearDue();
    const l = await lead();
    const id = await followUp(l, -1, { kind: 'task', assignedTo: ownerId });
    await tick(clock());
    expect(await notes(id)).toHaveLength(1);
  });
});

describe('failures', () => {
  it('one failing reminder does not block the others; the run is marked failed and the missed one is retried next time', async () => {
    await clearDue();
    const l = await lead();
    const good1 = await followUp(l, -2, { assignedTo: ownerId, title: 'Good one' });
    const poison = await followUp(l, -2, { assignedTo: ownerId, title: 'POISON task' });
    const good2 = await followUp(l, -2, { assignedTo: ownerId, title: 'Good two' });
    await t.db.query(`
      CREATE FUNCTION nexa_fail_poison() RETURNS trigger AS $$
      BEGIN IF NEW.title LIKE '%POISON%' THEN RAISE EXCEPTION 'simulated failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER nexa_poison BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION nexa_fail_poison();`);
    const now = new Date('2031-03-03T10:01:00Z');
    let firstRunId = '';
    try {
      const { started, done } = await tick(now);
      firstRunId = started.runs[0]!.runId;
      expect(done[0]).toMatchObject({ status: 'failed', error: '1 reminder(s) could not be created', result: { reminded: 2, errors: [{ taskId: poison, reason: 'Could not create the reminder' }] } });
      expect(JSON.stringify(done[0])).not.toContain('simulated failure'); // internal detail is not exposed
      expect((await task(good1)).reminder_sent_at).toBeTruthy();
      expect((await task(good2)).reminder_sent_at).toBeTruthy();
      expect((await task(poison)).reminder_sent_at).toBeNull(); // not marked, so it will be retried
      expect(await notes(poison)).toEqual([]); // and no half-written reminder
    } finally {
      await t.db.query('DROP TRIGGER nexa_poison ON notifications; DROP FUNCTION nexa_fail_poison();');
    }

    // Same 15-minute bucket: the failed run is reopened (attempts 2) and only the missed reminder is created.
    const retry = await startFollowUpReminders(deps(), new Date('2031-03-03T10:05:00Z'));
    expect(retry.runs.map((r) => r.runId)).toEqual([firstRunId]);
    const r = retry.runs[0]!;
    const done = await completeFollowUpRun(t.db, t.config.N8N_SERVICE_KEY, r.runId, r.runToken, undefined, new Date('2031-03-03T10:05:00Z'));
    expect(done).toMatchObject({ status: 'succeeded', attempts: 2, result: { reminded: 1, errors: [] } });
    for (const id of [good1, poison, good2]) expect(await notes(id), id).toHaveLength(1); // exactly one each, no duplicates
  });

  it('rejects wrong, missing and cross-run tokens, and runs of another workflow', async () => {
    await clearDue();
    await followUp(await lead(), -1);
    const a = (await startFollowUpReminders(deps(), new Date('2032-01-01T09:00:00Z'))).runs[0]!;
    const url = (id: string) => `/api/service/runs/${id}/follow-up-reminders`;
    expect((await t.app.inject({ method: 'POST', url: url(a.runId) })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: url(a.runId), headers: { 'x-run-token': 'f'.repeat(64) } })).statusCode).toBe(401);

    // A product-rescore run token cannot drive the reminder endpoint.
    await t.app.inject({ method: 'POST', url: `/api/w/${ws}/automation/workflows/product-rescore/run`, headers: { ...t.auth(owner), 'idempotency-key': 'wrong-workflow-1' } });
    const rescore = t.engine.calls.at(-1)!.payload;
    const wrong = await t.app.inject({ method: 'POST', url: url(rescore.runId), headers: { 'x-run-token': rescore.runToken } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error).toBe('wrong_workflow');

    expect((await t.app.inject({ method: 'POST', url: url(a.runId), headers: { 'x-run-token': a.runToken } })).statusCode).toBe(200);
  });

  it('a failure reported by n8n marks the run failed, and the next tick retries it', async () => {
    await clearDue();
    const id = await followUp(await lead(), -1, { assignedTo: ownerId });
    const when = new Date('2033-05-05T07:00:00Z');
    const a = (await startFollowUpReminders(deps(), when)).runs[0]!;
    const fail = await t.app.inject({ method: 'POST', url: `/api/service/runs/${a.runId}/fail`, headers: { 'x-run-token': a.runToken }, payload: { message: 'n8n could not reach the API' } });
    expect(fail.json().run).toMatchObject({ status: 'failed', error: 'n8n could not reach the API' });
    expect((await task(id)).reminder_sent_at).toBeNull();
    const retry = await tick(new Date('2033-05-05T07:05:00Z'));
    expect(retry.done[0]).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect(await notes(id)).toHaveLength(1);
  });
});

describe('notifications, summary and workspace isolation', () => {
  it('marks notifications read one at a time or all at once, and only for the signed-in person', async () => {
    await clearDue();
    const l = await lead();
    await followUp(l, -1, { assignedTo: viewerId });
    await followUp(l, -1, { assignedTo: viewerId });
    await tick(clock());
    const list = (await call('GET', `/api/w/${ws}/notifications`, viewer)).json().notifications;
    const unread = list.filter((x: { readAt: string | null }) => x.readAt === null);
    expect(unread.length).toBeGreaterThanOrEqual(2);
    expect((await call('POST', `/api/w/${ws}/notifications/${unread[0].id}/read`, viewer)).json()).toEqual({ updated: 1 });
    expect((await call('POST', `/api/w/${ws}/notifications/${unread[0].id}/read`, owner)).statusCode).toBe(404); // someone else's
    expect((await call('POST', `/api/w/${ws}/notifications/${unread[0].id}/read`, other)).statusCode).toBe(404);
    const all = (await call('POST', `/api/w/${ws}/notifications/read-all`, viewer)).json();
    expect(all.updated).toBe(unread.length - 1);
    const summary = (await call('GET', `/api/w/${ws}/crm/summary`, viewer)).json();
    expect(summary.unreadNotifications).toBe(0);
  });

  it('keeps each workspace\'s reminders separate', async () => {
    await clearDue();
    const mine = await followUp(await lead(), -1, { assignedTo: ownerId });
    const theirLead = await lead(otherWs, other);
    const theirs = await followUp(theirLead, -1, { assignedTo: otherOwnerId }, otherWs, other);
    const { started } = await tick(clock());
    expect(started.runs.map((r) => r.workspaceId).sort()).toEqual([ws, otherWs].sort());
    expect((await notes(mine)).map((r) => r.user_id)).toEqual([ownerId]);
    expect((await notes(theirs)).map((r) => r.user_id)).toEqual([otherOwnerId]);
    const otherList = (await call('GET', `/api/w/${otherWs}/notifications`, other)).json().notifications;
    expect(otherList.length).toBe(1);
    expect((await call('GET', `/api/w/${ws}/notifications`, other)).statusCode).toBe(404);
  });

  it('the database refuses a notification for someone who is not a member of the workspace', async () => {
    await expect(t.db.query("INSERT INTO notifications (workspace_id, user_id, kind, title) VALUES ($1, $2, 'x', 'x')", [ws, otherOwnerId])).rejects.toThrow(/foreign key/i);
  });

  it('the summary counts overdue and upcoming follow-ups', async () => {
    await clearDue();
    const l = await lead();
    await followUp(l, -5);
    await followUp(l, 3);
    await followUp(l, 48);
    const s = (await call('GET', `/api/w/${ws}/crm/summary`, owner)).json();
    expect(s).toMatchObject({ followUpsOverdue: 1, followUpsNext24h: 1 });
    expect(s.total).toBeGreaterThan(0);
  });

  it('appears in the automation catalogue as a schedule-only workflow, with its runs in the history', async () => {
    const wf = (await call('GET', `/api/w/${ws}/automation/workflows`, admin)).json();
    const entry = wf.workflows.find((w: { key: string }) => w.key === 'follow-up-reminders');
    expect(entry).toMatchObject({ manual: false, name: 'Follow-up reminders' });
    expect(wf.workflows.find((w: { key: string }) => w.key === 'product-rescore').manual).toBe(true);
    expect(wf.runs.some((r: { workflowKey: string }) => r.workflowKey === 'follow-up-reminders')).toBe(true);
    // It cannot be started by hand through the dashboard endpoint.
    const run = await call('POST', `/api/w/${ws}/automation/workflows/follow-up-reminders/run`, owner, undefined, { 'idempotency-key': 'manual-attempt-1' });
    expect(run.statusCode).toBe(404);
  });
});
