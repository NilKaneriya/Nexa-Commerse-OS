import type { Db } from './pool.js';
import { audit } from '../services/audit.js';
import { normalizePhone } from '@nexa/shared';
import type { SeedResult } from './seed.js';

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
const ahead = (hours: number) => new Date(Date.now() + hours * 3_600_000);

interface SeedLead {
  key: string; name: string; phone: string | null; email: string | null; source: string; consent: string; consentNote?: string;
  stage: string; lostReason?: string; assignee: 'owner' | 'viewer' | null; sku: string | null; createdHoursAgo: number;
}

const LEADS: SeedLead[] = [
  { key: 'sara', name: 'Sara Al Mansoori', phone: '050 111 0001', email: 'sara.m@example.com', source: 'website_form', consent: 'granted', consentNote: 'Ticked the opt-in box on the website form', stage: 'qualified', assignee: 'owner', sku: 'NX-LED-001', createdHoursAgo: 72 },
  { key: 'omar', name: 'Omar Khalid', phone: '050 222 0002', email: null, source: 'whatsapp', consent: 'unknown', stage: 'new', assignee: null, sku: 'NX-MSG-003', createdHoursAgo: 5 },
  { key: 'priya', name: 'Priya Nair', phone: '055 333 0003', email: 'priya.n@example.com', source: 'meta_lead_ad', consent: 'granted', consentNote: 'Opted in through the Meta lead form', stage: 'contacted', assignee: 'owner', sku: 'NX-BTL-002', createdHoursAgo: 48 },
  { key: 'fatima', name: 'Fatima Hassan', phone: '054 444 0004', email: null, source: 'instagram', consent: 'requested', consentNote: 'Asked in a DM, waiting for a reply', stage: 'new', assignee: 'owner', sku: 'NX-ORG-004', createdHoursAgo: 20 },
  { key: 'john', name: 'John Miller', phone: '056 555 0005', email: 'john.m@example.com', source: 'referral', consent: 'withdrawn', consentNote: 'Replied STOP', stage: 'lost', lostReason: 'Opted out of messages', assignee: null, sku: null, createdHoursAgo: 120 },
  { key: 'layla', name: 'Layla Rahman', phone: '052 666 0006', email: 'layla@example.com', source: 'event', consent: 'granted', consentNote: 'Gave consent at the pop-up event', stage: 'proposal', assignee: 'owner', sku: 'NX-CAM-005', createdHoursAgo: 96 },
  { key: 'ahmed', name: 'Ahmed Youssef', phone: '050 777 0007', email: null, source: 'whatsapp', consent: 'unknown', stage: 'new', assignee: null, sku: null, createdHoursAgo: 2 },
];

/**
 * Demo CRM and inbox data for the demo workspace, plus one lead in the other workspace that shares a phone number
 * with a demo lead (to show that duplicates are only detected inside one workspace). Idempotent.
 * Messages are labelled as simulated: nothing here was sent to anyone.
 */
export async function seedCrmDemo(db: Db, seed: SeedResult): Promise<{ created: boolean }> {
  const ws = seed.workspaces.demo;
  const existing = await db.query('SELECT 1 FROM leads WHERE workspace_id = $1 LIMIT 1', [ws]);
  if (existing.rows[0]) return { created: false };

  const owner = seed.users.owner.id;
  const viewer = seed.users.viewer.id;
  const actor = { type: 'user' as const, userId: owner };
  const products = new Map((await db.query<{ sku: string; id: string }>('SELECT sku, id FROM products WHERE workspace_id = $1', [ws])).rows.map((r) => [r.sku, r.id]));

  const leadIds: Record<string, string> = {};
  for (const l of LEADS) {
    const created = ago(l.createdHoursAgo);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO leads (workspace_id, name, phone, phone_norm, email, email_norm, source, consent_status, consent_note, consent_updated_at, stage, lost_reason,
         stage_changed_at, assigned_to, product_interest_id, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17) RETURNING id`,
      [ws, l.name, l.phone, normalizePhone(l.phone), l.email, l.email?.toLowerCase() ?? null, l.source, l.consent, l.consentNote ?? null,
       l.consent === 'unknown' ? null : created, l.stage, l.lostReason ?? null, created, l.assignee === 'owner' ? owner : l.assignee === 'viewer' ? viewer : null,
       l.sku ? products.get(l.sku) ?? null : null, owner, created]);
    leadIds[l.key] = rows[0]!.id;
    await audit(db, { workspaceId: ws, actor, action: 'lead.created', entityType: 'lead', entityId: rows[0]!.id, metadata: { source: l.source, consent: l.consent, via: 'seed' } });
  }

  // Same phone as Sara, but in another client's workspace: allowed, because duplicates are per workspace.
  await db.query(
    `INSERT INTO leads (workspace_id, name, phone, phone_norm, source) VALUES ($1,'Other Store Customer','050 111 0001','+971501110001','manual')`, [seed.workspaces.other]);

  const note = (lead: string, body: string, hours: number) =>
    db.query('INSERT INTO lead_notes (workspace_id, lead_id, author_user_id, body, created_at) VALUES ($1,$2,$3,$4,$5)', [ws, leadIds[lead], owner, body, ago(hours)]);
  await note('sara', 'Wants the desk lamp for her home office. Asked about a bundle with the organiser.', 70);
  await note('sara', 'Budget confirmed around AED 100. Prefers delivery after 5pm.', 24);
  await note('priya', 'Interested in 2 water bottles as gifts. Will confirm quantity.', 40);
  await note('layla', 'Saw the dash camera at the pop-up. Comparing with a competitor.', 90);

  const task = (lead: string, title: string, kind: 'task' | 'follow_up', due: Date | null, assignee: string | null) =>
    db.query('INSERT INTO lead_tasks (workspace_id, lead_id, title, kind, due_at, assigned_to, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)', [ws, leadIds[lead], title, kind, due, assignee, owner]);
  await task('sara', 'Call Sara about the desk lamp quote', 'follow_up', ago(3), owner); // overdue: the n8n reminder workflow will pick this up
  await task('omar', 'Reply to Omar about the massager', 'follow_up', ahead(2), owner);
  await task('priya', 'Check in with Priya about the quantity', 'follow_up', ahead(20), owner);
  await task('priya', 'Send the product catalogue PDF', 'task', null, owner);
  await task('layla', 'Confirm the proposal with Layla', 'follow_up', ago(26), owner);

  // ---- conversations (WhatsApp, demo mode) -------------------------------------------------
  interface Msg { dir: 'in' | 'out'; body: string; hoursAgo: number }
  const conv = async (key: string | null, name: string, phone: string, status: string, handler: string, reason: string | null, msgs: Msg[]) => {
    const handle = normalizePhone(phone)!;
    const last = msgs[msgs.length - 1]!;
    const lastIn = [...msgs].reverse().find((m) => m.dir === 'in');
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO conversations (workspace_id, lead_id, channel, provider, customer_name, customer_handle, status, handler, handoff_reason, handoff_at, last_message_at, last_inbound_at, created_at)
       VALUES ($1,$2,'whatsapp','mock',$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [ws, key ? leadIds[key] : null, name, handle, status, handler, reason, reason ? ago(last.hoursAgo) : null, ago(last.hoursAgo), lastIn ? ago(lastIn.hoursAgo) : null, ago(msgs[0]!.hoursAgo)]);
    const id = rows[0]!.id;
    for (const m of msgs) {
      await db.query(
        `INSERT INTO messages (workspace_id, conversation_id, direction, sender_type, sender_user_id, body, delivery, provider_message_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [ws, id, m.dir === 'in' ? 'inbound' : 'outbound', m.dir === 'in' ? 'customer' : 'team', m.dir === 'in' ? null : owner, m.body,
         m.dir === 'in' ? 'received' : 'simulated', m.dir === 'in' ? null : `seed-${id}-${m.hoursAgo}`, ago(m.hoursAgo)]);
    }
    return id;
  };

  await conv('sara', 'Sara Al Mansoori', '0501110001', 'open', 'assistant', null, [
    { dir: 'in', body: 'Hi! I saw the desk lamp on your Instagram. Is it still available?', hoursAgo: 26 },
    { dir: 'out', body: 'Hello Sara! Thanks for reaching out. A team member will check and get back to you.', hoursAgo: 25.5 },
    { dir: 'in', body: 'Great. How much is the desk lamp?', hoursAgo: 0.4 },
  ]);
  await conv('omar', 'Omar Khalid', '0502220002', 'needs_human', 'human', 'Stock availability: the system holds no stock data yet', [
    { dir: 'in', body: 'Hello, is the neck massager in stock? Can you deliver to Sharjah tomorrow?', hoursAgo: 1.5 },
  ]);
  await conv('priya', 'Priya Nair', '0553330003', 'open', 'assistant', null, [
    { dir: 'in', body: 'Hi, I filled the form for the water bottle.', hoursAgo: 47 },
    { dir: 'out', body: 'Hi Priya, thanks for your interest. Which bottle size are you after?', hoursAgo: 46.5 },
    { dir: 'in', body: 'The 750ml one. What is the price?', hoursAgo: 46 },
    { dir: 'out', body: 'The Insulated Steel Water Bottle 750ml is AED 69.00 (VAT included).', hoursAgo: 45.5 },
    { dir: 'in', body: 'Thanks! I will confirm the quantity tomorrow.', hoursAgo: 45 },
  ]);
  await conv(null, 'Unknown Visitor', '0529990009', 'open', 'assistant', null, [
    { dir: 'in', body: 'Hello, do you sell the mini dash camera?', hoursAgo: 0.2 },
  ]);
  await conv('john', 'John Miller', '0565550005', 'open', 'assistant', null, [
    { dir: 'in', body: 'Please stop messaging me.', hoursAgo: 3 },
  ]);

  await note('sara', 'Customer asked about price on WhatsApp (see the inbox).', 0.3);
  return { created: true };
}
