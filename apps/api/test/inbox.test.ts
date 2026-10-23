import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string, other: string, operator: string;
let ws: string, otherWs: string;
let ownerId: string;
let phoneCounter = 0;

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  other = await t.login('owner@other.demo');
  ws = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;
  ownerId = t.seed.users.owner.id;
  await t.addMember('ops@nexa.demo', 'operator');
  operator = await t.login('ops@nexa.demo');
});
afterAll(() => t.close());

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown) =>
  t.app.inject({ method, url, headers: t.auth(token), payload: payload as object | undefined });
const api = (path: string) => `/api/w/${ws}${path}`;
const nextPhone = () => `05577${String(10000 + ++phoneCounter)}`; // 0557710001, ...
const normalized = (p: string) => `+971${p.slice(1)}`;

/** A new demo conversation from a fresh customer. */
async function demoConv(text: string, opts: { phone?: string; name?: string; token?: string } = {}) {
  const phone = opts.phone ?? nextPhone();
  const res = await call('POST', api('/conversations/demo'), opts.token ?? owner, { customerName: opts.name ?? 'Test Customer', phone, text });
  expect(res.statusCode).toBe(201);
  return { id: res.json().conversation.id as string, phone, body: res.json() };
}
const genDraft = async (convId: string, token = owner) => {
  const res = await call('POST', api(`/conversations/${convId}/draft`), token);
  expect(res.statusCode).toBe(201);
  return res.json();
};
const outboundCount = async (convId: string) => (await t.db.query("SELECT count(*)::int n FROM messages WHERE conversation_id = $1 AND direction = 'outbound'", [convId])).rows[0].n as number;
const lampId = async () => (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku = 'NX-LED-001'", [ws])).rows[0].id as string;

describe('conversations and lead association', () => {
  it('starts a demo conversation, labelled as demo mode, with the customer message in the history', async () => {
    const { body } = await demoConv('Hi, how much is the desk lamp?', { name: 'Sara Ahmed' });
    expect(body.conversation).toMatchObject({ channel: 'whatsapp', provider: 'mock', demoMode: true, status: 'open', handler: 'assistant', customerName: 'Sara Ahmed', leadId: null });
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toMatchObject({ direction: 'inbound', senderType: 'customer', delivery: 'received', body: 'Hi, how much is the desk lamp?' });
  });

  it('normalises the phone and reuses the same conversation for the same customer', async () => {
    const phone = nextPhone();
    const a = await demoConv('first message', { phone });
    const b = await demoConv('second message', { phone: normalized(phone).replace('+971', '00971') });
    expect(b.id).toBe(a.id);
    expect(b.body.messages.map((m: { body: string }) => m.body)).toEqual(['first message', 'second message']);
    expect(b.body.conversation.customerHandle).toBe(normalized(phone));
  });

  it('links a new conversation to an existing lead with the same phone number', async () => {
    const phone = nextPhone();
    const lead = (await call('POST', api('/leads'), owner, { name: 'Known Kim', phone, source: 'referral' })).json();
    const { body } = await demoConv('hello', { phone: `+971 ${phone.slice(1, 3)} ${phone.slice(3)}` });
    expect(body.conversation).toMatchObject({ leadId: lead.id, leadName: 'Known Kim' });
    const detail = (await call('GET', api(`/leads/${lead.id}`), owner)).json();
    expect(detail.conversations).toHaveLength(1);
  });

  it('creates a lead from a conversation without assuming consent, and links instead of duplicating', async () => {
    const { id, phone } = await demoConv('interested in the camera', { name: 'New Nadia' });
    const created = await call('POST', api(`/conversations/${id}/lead`), owner);
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ linked: false, lead: { name: 'New Nadia', source: 'whatsapp', consentStatus: 'unknown', phoneNormalized: normalized(phone) } });
    const again = (await call('POST', api(`/conversations/${id}/lead`), owner)).json();
    expect(again).toMatchObject({ linked: true, lead: { id: created.json().lead.id } });
    expect((await call('GET', api(`/conversations/${id}`), owner)).json().conversation.leadId).toBe(created.json().lead.id);
    expect((await t.db.query("SELECT count(*)::int n FROM leads WHERE phone_norm = $1 AND workspace_id = $2", [normalized(phone), ws])).rows[0].n).toBe(1);
  });

  it('links to a lead that was created after the conversation started, rather than creating a duplicate', async () => {
    const { id, phone } = await demoConv('hello there', { name: 'Late Lena' });
    const lead = (await call('POST', api('/leads'), owner, { name: 'Late Lena', phone, source: 'manual' })).json();
    const res = (await call('POST', api(`/conversations/${id}/lead`), owner)).json();
    expect(res).toMatchObject({ linked: true, lead: { id: lead.id } });
  });

  it('lists conversations with previews, filters by status and searches', async () => {
    const { id } = await demoConv('searchable-unique-text here', { name: 'Searchable Sam' });
    const list = (await call('GET', api('/conversations?q=Searchable'), owner)).json().conversations;
    expect(list.map((c: { id: string }) => c.id)).toEqual([id]);
    expect(list[0].lastMessagePreview).toContain('searchable-unique-text');
    expect((await call('GET', api('/conversations?status=bogus'), owner)).statusCode).toBe(400);
  });

  it('validates the demo conversation input', async () => {
    expect((await call('POST', api('/conversations/demo'), owner, { customerName: 'X', phone: 'abc', text: 'hi' })).statusCode).toBe(400);
    expect((await call('POST', api('/conversations/demo'), owner, { customerName: '', phone: '0551111111', text: 'hi' })).statusCode).toBe(400);
    expect((await call('POST', api('/conversations/demo'), owner, { customerName: 'X', phone: '0551111111', text: '  ' })).statusCode).toBe(400);
  });
});

describe('reply drafts are grounded in real catalogue data', () => {
  it('quotes the real database price, records the facts it used, and is never sent automatically', async () => {
    const { id } = await demoConv('How much is the desk lamp?');
    const before = t.channel.outbox.length;
    const draft = await genDraft(id);
    expect(draft).toMatchObject({ status: 'pending_approval', provider: 'mock-grounded-v1', intent: 'price', requiresHuman: false });
    expect(draft.body).toContain('AED 79.00');
    expect(draft.grounding).toContainEqual(expect.objectContaining({ type: 'product_price', sku: 'NX-LED-001', value: 79 }));
    // Drafting never sends: no outbound message, nothing in the channel.
    expect(await outboundCount(id)).toBe(0);
    expect(t.channel.outbox.length).toBe(before);
    const conv = (await call('GET', api(`/conversations/${id}`), owner)).json();
    expect(conv.pendingDraft.id).toBe(draft.id);
    expect(conv.conversation.hasPendingDraft).toBe(true);
  });

  it('follows a price change in the database: the draft quotes today\'s price', async () => {
    const created = (await call('POST', api('/products'), owner, { sku: 'ZP-1', name: 'Zephyr Pocket Speaker', sellingPriceAed: 120 })).json();
    const { id } = await demoConv('price of the zephyr speaker?');
    expect((await genDraft(id)).body).toContain('AED 120.00');
    await call('PATCH', api(`/products/${created.id}`), owner, { sellingPriceAed: 135 });
    expect((await genDraft(id)).body).toContain('AED 135.00');
  });

  it('never exposes internal costs, margins, supplier names or scores', async () => {
    const lamp = await lampId();
    const econ = (await call('GET', api(`/products/${lamp}/economics`), owner)).json();
    const supplier = econ.quote.supplierName as string;
    const secrets = [econ.costs.landedCostAed, econ.costs.grossProfitAed, econ.costs.breakEvenCpaAed, econ.costs.productCostAed, econ.score.total]
      .map((n: number) => n.toFixed(2));
    for (const text of ['How much is the desk lamp?', 'tell me about the lamp', 'what is your margin on the lamp?', 'who is your supplier for the lamp and what is the cost price']) {
      const { id } = await demoConv(text);
      const d = await genDraft(id);
      const all = `${d.body} ${JSON.stringify(d.grounding)}`;
      for (const s of secrets) expect(all, `${text} leaked ${s}`).not.toContain(s);
      expect(all).not.toContain(supplier);
      expect(all.toLowerCase()).not.toMatch(/landed|margin|break-even|supplier|score/);
    }
  });

  it('every AED amount in a draft equals a current catalogue price, across many customer messages', async () => {
    const prices = (await t.db.query('SELECT selling_price_aed FROM products WHERE workspace_id = $1', [ws])).rows.map((r) => r.selling_price_aed as number);
    for (const text of ['price of the camera', 'how much is the bottle', 'how much is the massager', 'tell me about the organiser', 'how much?', 'hello', 'can I have the lamp for 40 aed']) {
      const { id } = await demoConv(text);
      const d = await genDraft(id);
      for (const m of d.body.matchAll(/AED\s*([\d.,]+)/g)) {
        expect(prices.some((p) => Math.abs(p - Number((m[1] as string).replace(/,/g, ''))) < 0.005), `${text} -> ${d.body}`).toBe(true);
      }
    }
  });

  it('does not offer archived or rejected products, even if the customer asks for them by name', async () => {
    const hidden = (await call('POST', api('/products'), owner, { sku: 'HID-1', name: 'Hidden Gadget Pro', sellingPriceAed: 222 })).json();
    const rej = (await call('POST', api('/products'), owner, { sku: 'REJ-1', name: 'Rejected Widget Max', sellingPriceAed: 333, status: 'rejected' })).json();
    await call('POST', api(`/products/${hidden.id}/archive`), owner);
    expect(rej.status).toBe('rejected');
    for (const text of ['price of the hidden gadget pro', 'price of the rejected widget max']) {
      const { id } = await demoConv(text);
      const d = await genDraft(id);
      expect(d.body).not.toMatch(/222|333|Hidden Gadget|Rejected Widget/);
      expect(d.flags).toContain('product_not_identified');
    }
  });

  it('uses the lead\'s product interest to answer "how much is it?"', async () => {
    const phone = nextPhone();
    const camera = (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku = 'NX-CAM-005'", [ws])).rows[0].id;
    await call('POST', api('/leads'), owner, { name: 'Interest Ivan', phone, productInterestId: camera });
    const { id } = await demoConv('how much is it?', { phone });
    const d = await genDraft(id);
    expect(d.body).toContain('AED 149.00');
    expect(d.flags).toContain('product_taken_from_lead_interest');
  });

  it('keeps only one pending draft: a new draft supersedes the previous one', async () => {
    const { id } = await demoConv('price of the bottle');
    const first = await genDraft(id);
    const second = await genDraft(id);
    const rows = (await t.db.query('SELECT id, status FROM reply_drafts WHERE conversation_id = $1 ORDER BY created_at', [id])).rows;
    expect(rows).toEqual([{ id: first.id, status: 'superseded' }, { id: second.id, status: 'pending_approval' }]);
    expect((await call('POST', api(`/drafts/${first.id}/approve`), owner, {})).statusCode).toBe(409);
  });

  it('refuses to draft with nothing to reply to, or on a closed conversation', async () => {
    const { id } = await demoConv('hi');
    await call('POST', api(`/conversations/${id}/close`), owner);
    expect((await call('POST', api(`/conversations/${id}/draft`), owner)).statusCode).toBe(409);
    await call('POST', api(`/conversations/${id}/reopen`), owner);
    await t.db.query('DELETE FROM messages WHERE conversation_id = $1', [id]);
    const res = await call('POST', api(`/conversations/${id}/draft`), owner);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('nothing_to_reply_to');
  });
});

describe('human approval before anything is sent', () => {
  it('sends only after a person approves, through the mock channel, recorded as simulated', async () => {
    const { id, phone } = await demoConv('How much is the water bottle?');
    const draft = await genDraft(id);
    expect(await outboundCount(id)).toBe(0);
    const res = await call('POST', api(`/drafts/${draft.id}/approve`), owner, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ delivery: 'simulated', draft: { status: 'sent', edited: false } });
    const out = t.channel.outbox.at(-1)!;
    expect(out).toMatchObject({ to: normalized(phone), conversationId: id, idempotencyKey: `draft-${draft.id}` });
    expect(out.text).toContain('AED 69.00');
    const msgs = res.json().conversation.messages;
    expect(msgs.at(-1)).toMatchObject({ direction: 'outbound', senderType: 'team', senderName: 'Demo Owner', delivery: 'simulated', draftId: draft.id });
    expect(await outboundCount(id)).toBe(1);
  });

  it('records who did what in the audit trail', async () => {
    const { id } = await demoConv('price of the massager');
    const draft = await genDraft(id, owner);
    await call('POST', api(`/drafts/${draft.id}/approve`), operator, {});
    const events = (await call('GET', api(`/conversations/${id}/history`), owner)).json().events;
    const byAction = Object.fromEntries(events.map((e: { action: string; actor: string }) => [e.action, e.actor]));
    expect(byAction['conversation.simulated_inbound']).toBe('Demo Owner');
    expect(byAction['draft.generated']).toBe('Demo Owner');
    expect(byAction['draft.approved']).toBe('ops');
    expect(byAction['message.sent']).toBe('ops');
    expect(events.find((e: { action: string }) => e.action === 'message.sent').metadata).toMatchObject({ delivery: 'simulated', channel: 'mock', via: 'approved_draft' });
  });

  it('a second approval is rejected and nothing is sent twice, even when clicked simultaneously', async () => {
    const { id } = await demoConv('price of the lamp');
    const draft = await genDraft(id);
    const before = t.channel.outbox.length;
    const results = await Promise.all([1, 2, 3, 4].map(() => call('POST', api(`/drafts/${draft.id}/approve`), owner, {})));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409]);
    expect(t.channel.outbox.length).toBe(before + 1);
    expect(await outboundCount(id)).toBe(1);
  });

  it('lets a person reject a draft; a rejected draft cannot be sent', async () => {
    const { id } = await demoConv('price of the camera');
    const draft = await genDraft(id);
    expect((await call('POST', api(`/drafts/${draft.id}/reject`), owner)).json().status).toBe('rejected');
    expect((await call('POST', api(`/drafts/${draft.id}/approve`), owner, {})).statusCode).toBe(409);
    expect((await call('POST', api(`/drafts/${draft.id}/reject`), owner)).statusCode).toBe(409);
    expect(await outboundCount(id)).toBe(0);
  });

  it('blocks a draft when a catalogue price changed after it was written (stale draft)', async () => {
    const p = (await call('POST', api('/products'), owner, { sku: 'STL-1', name: 'Stale Lantern Classic', sellingPriceAed: 90 })).json();
    const { id } = await demoConv('price of the stale lantern');
    const draft = await genDraft(id);
    expect(draft.body).toContain('AED 90.00');
    await call('PATCH', api(`/products/${p.id}`), owner, { sellingPriceAed: 95 });
    const before = t.channel.outbox.length;
    const res = await call('POST', api(`/drafts/${draft.id}/approve`), owner, {});
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'stale_draft', details: { changes: [{ sku: 'STL-1', draftPrice: 90, currentPrice: 95 }] } });
    expect(t.channel.outbox.length).toBe(before);
    const fresh = await genDraft(id);
    expect(fresh.body).toContain('AED 95.00');
    expect((await call('POST', api(`/drafts/${fresh.id}/approve`), owner, {})).statusCode).toBe(200);
  });

  it('blocks a draft whose product was archived after it was written', async () => {
    const p = (await call('POST', api('/products'), owner, { sku: 'ARC-9', name: 'Archivable Gizmo Nine', sellingPriceAed: 77 })).json();
    const { id } = await demoConv('price of the archivable gizmo');
    const draft = await genDraft(id);
    await call('POST', api(`/products/${p.id}/archive`), owner);
    const res = await call('POST', api(`/drafts/${draft.id}/approve`), owner, {});
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('stale_draft');
  });

  it('checks a human edit: a wrong price is blocked, a correct price is allowed and marked edited', async () => {
    const { id } = await demoConv('price of the desk lamp');
    const draft = await genDraft(id);
    const bad = await call('POST', api(`/drafts/${draft.id}/approve`), owner, { text: 'The lamp is AED 49.00 today only!' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toMatchObject({ error: 'ungrounded_price', details: { amounts: [49] } });
    const foreign = await call('POST', api(`/drafts/${draft.id}/approve`), owner, { text: 'The lamp is $79' });
    expect(foreign.statusCode).toBe(422);
    expect(foreign.json().details.foreignCurrency).toBe(true);
    expect(await outboundCount(id)).toBe(0);
    const stillPending = (await call('GET', api(`/conversations/${id}`), owner)).json().pendingDraft;
    expect(stillPending.status).toBe('pending_approval');

    const good = await call('POST', api(`/drafts/${draft.id}/approve`), owner, { text: 'Hi! The desk lamp is AED 79.00 including VAT.' });
    expect(good.statusCode).toBe(200);
    expect(good.json().draft).toMatchObject({ edited: true, body: 'Hi! The desk lamp is AED 79.00 including VAT.' });
    expect(t.channel.outbox.at(-1)!.text).toBe('Hi! The desk lamp is AED 79.00 including VAT.');
  });

  it('only an admin or owner can override the price check, and the override is audited', async () => {
    const { id } = await demoConv('price of the lamp');
    const draft = await genDraft(id);
    const text = 'Special price AED 55.00 for you';
    expect((await call('POST', api(`/drafts/${draft.id}/approve`), operator, { text })).statusCode).toBe(422);
    expect((await call('POST', api(`/drafts/${draft.id}/approve`), operator, { text, overridePriceCheck: true })).statusCode).toBe(403);
    expect(await outboundCount(id)).toBe(0);
    const ok = await call('POST', api(`/drafts/${draft.id}/approve`), owner, { text, overridePriceCheck: true });
    expect(ok.statusCode).toBe(200);
    const events = (await call('GET', api(`/conversations/${id}/history`), owner)).json().events.map((e: { action: string }) => e.action);
    expect(events).toContain('message.price_check_overridden');
  });

  it('keeps the draft pending when the channel fails, and a retry then succeeds', async () => {
    const { id } = await demoConv('price of the bottle');
    const draft = await genDraft(id);
    t.channel.failNext = true;
    const before = t.channel.outbox.length;
    const failed = await call('POST', api(`/drafts/${draft.id}/approve`), owner, {});
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ error: 'channel_error', message: expect.stringContaining('Nothing was sent') });
    expect(t.channel.outbox.length).toBe(before);
    expect(await outboundCount(id)).toBe(0);
    expect((await t.db.query('SELECT status FROM reply_drafts WHERE id = $1', [draft.id])).rows[0].status).toBe('pending_approval');
    const events = (await call('GET', api(`/conversations/${id}/history`), owner)).json().events.map((e: { action: string }) => e.action);
    expect(events).toContain('message.send_failed');

    const retry = await call('POST', api(`/drafts/${draft.id}/approve`), owner, {});
    expect(retry.statusCode).toBe(200);
    expect(await outboundCount(id)).toBe(1);
  });

  it('refuses to send through a live provider that is not configured: no silent fake send', async () => {
    const { id } = await demoConv('price of the camera');
    const draft = await genDraft(id);
    await t.db.query("UPDATE integration_status SET mode = 'live' WHERE workspace_id = $1 AND provider = 'whatsapp'", [ws]);
    try {
      const before = t.channel.outbox.length;
      const res = await call('POST', api(`/drafts/${draft.id}/approve`), owner, {});
      expect(res.statusCode).toBe(502);
      expect(res.json().message).toContain('not configured');
      expect(t.channel.outbox.length).toBe(before);
      expect(await outboundCount(id)).toBe(0);
      expect((await t.db.query('SELECT status FROM reply_drafts WHERE id = $1', [draft.id])).rows[0].status).toBe('pending_approval');
    } finally {
      await t.db.query("UPDATE integration_status SET mode = 'mock' WHERE workspace_id = $1 AND provider = 'whatsapp'", [ws]);
    }
  });

  it('human-written messages go through the same price check and channel', async () => {
    const { id } = await demoConv('hello');
    const ok = await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'Hello! How can I help you today?' });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().delivery).toBe('simulated');
    const bad = await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'Everything is AED 1.00' });
    expect(bad.statusCode).toBe(422);
    expect((await call('POST', api(`/conversations/${id}/messages`), owner, { text: '   ' })).statusCode).toBe(400);
    expect(await outboundCount(id)).toBe(1);
  });
});

describe('consent and the 24-hour service window', () => {
  it('blocks every message to a customer who opted out, and leaves the draft pending', async () => {
    const phone = nextPhone();
    const lead = (await call('POST', api('/leads'), owner, { name: 'Opted Out Olga', phone, consentStatus: 'withdrawn' })).json();
    const { id } = await demoConv('price of the lamp', { phone });
    const draft = await genDraft(id);
    const before = t.channel.outbox.length;
    const res = await call('POST', api(`/drafts/${draft.id}/approve`), owner, {});
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('consent_withdrawn');
    expect((await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'Hello' })).json().error).toBe('consent_withdrawn');
    expect(t.channel.outbox.length).toBe(before);
    expect((await call('GET', api(`/conversations/${id}`), owner)).json().sendGuard).toMatchObject({ allowed: false, code: 'consent_withdrawn' });
    // Granting consent again unblocks it.
    await call('PATCH', api(`/leads/${lead.id}`), owner, { consentStatus: 'granted' });
    expect((await call('POST', api(`/drafts/${draft.id}/approve`), owner, {})).statusCode).toBe(200);
  });

  it('without consent, replies are allowed only within 24 hours of the customer\'s message', async () => {
    const { id } = await demoConv('hello');
    expect((await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'Hi there!' })).statusCode).toBe(201);
    await t.db.query("UPDATE conversations SET last_inbound_at = now() - interval '25 hours' WHERE id = $1", [id]);
    const late = await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'Following up' });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('outside_service_window');
    // A new customer message reopens the window.
    await call('POST', api(`/conversations/${id}/simulate-inbound`), owner, { text: 'Sorry, I am back' });
    expect((await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'Welcome back!' })).statusCode).toBe(201);
  });

  it('with granted consent, messages are allowed outside the window', async () => {
    const phone = nextPhone();
    await call('POST', api('/leads'), owner, { name: 'Granted Gus', phone, consentStatus: 'granted', consentNote: 'Opted in on the website form' });
    const { id } = await demoConv('hello', { phone });
    await t.db.query("UPDATE conversations SET last_inbound_at = now() - interval '10 days' WHERE id = $1", [id]);
    expect((await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'Your order update' })).statusCode).toBe(201);
  });
});

describe('human handoff', () => {
  it('a question the system has no data for becomes a holding reply and flags the conversation for a person', async () => {
    const { id } = await demoConv('Is the desk lamp in stock? When can you deliver?');
    const draft = await genDraft(id);
    expect(draft).toMatchObject({ requiresHuman: true, intent: expect.stringMatching(/^handoff_/) });
    expect(draft.grounding).toEqual([]);
    expect(draft.body).not.toMatch(/AED|in stock|days/);
    const conv = (await call('GET', api(`/conversations/${id}`), owner)).json().conversation;
    expect(conv).toMatchObject({ status: 'needs_human', handler: 'human', assignedTo: null });
    expect(conv.handoffReason).toBeTruthy();
    const queue = (await call('GET', api('/conversations?status=needs_human'), owner)).json().conversations;
    expect(queue.some((c: { id: string }) => c.id === id)).toBe(true);
    const events = (await call('GET', api(`/conversations/${id}/history`), owner)).json().events;
    expect(events.find((e: { action: string }) => e.action === 'conversation.handoff_requested').metadata).toMatchObject({ by: 'draft_provider' });
  });

  it('a team member takes over, then hands back to the assistant', async () => {
    const { id } = await demoConv('I want a refund');
    await genDraft(id);
    const taken = (await call('POST', api(`/conversations/${id}/take-over`), owner, {})).json().conversation;
    expect(taken).toMatchObject({ status: 'open', handler: 'human', assignedTo: ownerId, assignedName: 'Demo Owner' });
    const back = (await call('POST', api(`/conversations/${id}/return-to-assistant`), owner)).json().conversation;
    expect(back).toMatchObject({ status: 'open', handler: 'assistant', assignedTo: null, handoffReason: null });
    const actions = (await call('GET', api(`/conversations/${id}/history`), owner)).json().events.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['conversation.handoff_requested', 'conversation.taken_over', 'conversation.returned_to_assistant']));
  });

  it('a person can ask for human help manually, with a reason', async () => {
    const { id } = await demoConv('hello');
    const res = (await call('POST', api(`/conversations/${id}/request-human`), owner, { reason: 'VIP customer' })).json().conversation;
    expect(res).toMatchObject({ status: 'needs_human', handoffReason: 'VIP customer' });
    expect((await call('POST', api(`/conversations/${id}/request-human`), owner, { reason: 'x' })).statusCode).toBe(400);
  });

  it('closed conversations cannot be sent to and reopen when the customer writes again', async () => {
    const { id } = await demoConv('hello');
    expect((await call('POST', api(`/conversations/${id}/close`), owner)).json().conversation.status).toBe('closed');
    expect((await call('POST', api(`/conversations/${id}/messages`), owner, { text: 'hi' })).statusCode).toBe(409);
    await call('POST', api(`/conversations/${id}/simulate-inbound`), owner, { text: 'are you there?' });
    expect((await call('GET', api(`/conversations/${id}`), owner)).json().conversation.status).toBe('open');
  });
});

describe('workspace isolation', () => {
  let convId: string, draftId: string, phone: string;
  beforeAll(async () => {
    const c = await demoConv('price of the lamp', { name: 'Private Priya' });
    convId = c.id; phone = c.phone;
    draftId = (await genDraft(convId)).id;
  });

  it('another client cannot see or act on the conversation or draft through any route', async () => {
    const attempts: [string, 'GET' | 'POST', string, unknown?][] = [
      ['detail via own path', 'GET', `/api/w/${otherWs}/conversations/${convId}`],
      ['history', 'GET', `/api/w/${otherWs}/conversations/${convId}/history`],
      ['simulate', 'POST', `/api/w/${otherWs}/conversations/${convId}/simulate-inbound`, { text: 'x' }],
      ['draft', 'POST', `/api/w/${otherWs}/conversations/${convId}/draft`],
      ['send', 'POST', `/api/w/${otherWs}/conversations/${convId}/messages`, { text: 'x' }],
      ['take over', 'POST', `/api/w/${otherWs}/conversations/${convId}/take-over`, {}],
      ['request human', 'POST', `/api/w/${otherWs}/conversations/${convId}/request-human`, { reason: 'abc' }],
      ['return', 'POST', `/api/w/${otherWs}/conversations/${convId}/return-to-assistant`],
      ['close', 'POST', `/api/w/${otherWs}/conversations/${convId}/close`],
      ['lead from conversation', 'POST', `/api/w/${otherWs}/conversations/${convId}/lead`],
      ['approve', 'POST', `/api/w/${otherWs}/drafts/${draftId}/approve`, {}],
      ['reject', 'POST', `/api/w/${otherWs}/drafts/${draftId}/reject`],
      ['demo path detail', 'GET', `/api/w/${ws}/conversations/${convId}`],
      ['demo path approve', 'POST', `/api/w/${ws}/drafts/${draftId}/approve`, {}],
    ];
    const before = t.channel.outbox.length;
    for (const [name, method, url, body] of attempts) expect((await call(method, url, other, body)).statusCode, name).toBe(404);
    expect(t.channel.outbox.length).toBe(before);
    expect((await t.db.query('SELECT status FROM reply_drafts WHERE id = $1', [draftId])).rows[0].status).toBe('pending_approval');
  });

  it('each client sees only its own conversations, even for the same customer phone number', async () => {
    const theirs = await demoConv('hello from the other store', { phone, token: other, name: 'Same Phone Different Store' }).catch(() => null);
    expect(theirs).toBeNull(); // the demo endpoint is workspace-scoped: posting to the demo workspace with an outsider token is a 404
    const res = await call('POST', `/api/w/${otherWs}/conversations/demo`, other, { customerName: 'Same Phone', phone, text: 'hello from the other store' });
    expect(res.statusCode).toBe(201);
    expect(res.json().conversation.id).not.toBe(convId);
    const mine = (await call('GET', `/api/w/${otherWs}/conversations`, other)).json().conversations;
    expect(mine.map((c: { customerName: string }) => c.customerName)).toEqual(['Same Phone']);
    const demo = (await call('GET', api('/conversations?status=all'), owner)).json().conversations;
    expect(demo.some((c: { id: string }) => c.id === res.json().conversation.id)).toBe(false);
  });

  it('a customer in one workspace is never linked to another workspace\'s lead', async () => {
    const otherLead = (await call('POST', `/api/w/${otherWs}/leads`, other, { name: 'Other Store Lead', phone: '0556660001' })).json();
    const { body } = await demoConv('hello', { phone: '0556660001' });
    expect(body.conversation.leadId).toBeNull();
    expect(otherLead.id).toBeTruthy();
  });

  it('the database blocks cross-workspace messages, drafts and conversation links', async () => {
    await expect(t.db.query("INSERT INTO messages (workspace_id, conversation_id, direction, sender_type, body, delivery) VALUES ($1, $2, 'inbound', 'customer', 'x', 'received')", [otherWs, convId])).rejects.toThrow(/foreign key/i);
    await expect(t.db.query("INSERT INTO reply_drafts (workspace_id, conversation_id, body, original_body, provider, intent) VALUES ($1, $2, 'x', 'x', 'p', 'i')", [otherWs, convId])).rejects.toThrow(/foreign key/i);
    const demoLead = (await call('POST', api('/leads'), owner, { name: 'DB Lead', email: 'dblead@example.com' })).json().id;
    await expect(t.db.query("INSERT INTO conversations (workspace_id, lead_id, channel, customer_name, customer_handle) VALUES ($1, $2, 'whatsapp', 'x', '+971500000000')", [otherWs, demoLead])).rejects.toThrow(/foreign key/i);
  });
});

describe('permissions', () => {
  it('a viewer can read the inbox and history but cannot create, draft, approve, send or hand off', async () => {
    const { id } = await demoConv('price of the lamp');
    const draft = await genDraft(id);
    for (const url of [api('/conversations'), api(`/conversations/${id}`), api(`/conversations/${id}/history`)]) {
      expect((await call('GET', url, viewer)).statusCode, url).toBe(200);
    }
    const before = t.channel.outbox.length;
    const writes: [string, unknown][] = [
      [api('/conversations/demo'), { customerName: 'V', phone: '0551234567', text: 'hi' }],
      [api(`/conversations/${id}/simulate-inbound`), { text: 'x' }],
      [api(`/conversations/${id}/draft`), undefined],
      [api(`/conversations/${id}/messages`), { text: 'x' }],
      [api(`/drafts/${draft.id}/approve`), {}],
      [api(`/drafts/${draft.id}/reject`), undefined],
      [api(`/conversations/${id}/take-over`), {}],
      [api(`/conversations/${id}/request-human`), { reason: 'abc' }],
      [api(`/conversations/${id}/return-to-assistant`), undefined],
      [api(`/conversations/${id}/close`), undefined],
      [api(`/conversations/${id}/lead`), undefined],
    ];
    for (const [url, body] of writes) expect((await call('POST', url, viewer, body)).statusCode, url).toBe(403);
    expect(t.channel.outbox.length).toBe(before);
    expect((await t.db.query('SELECT status FROM reply_drafts WHERE id = $1', [draft.id])).rows[0].status).toBe('pending_approval');
  });

  it('an operator can draft, approve and hand off', async () => {
    const { id } = await demoConv('price of the camera');
    const d = await genDraft(id, operator);
    expect((await call('POST', api(`/drafts/${d.id}/approve`), operator, {})).statusCode).toBe(200);
    expect((await call('POST', api(`/conversations/${id}/take-over`), operator, {})).statusCode).toBe(200);
  });

  it('requires authentication', async () => {
    expect((await t.app.inject({ method: 'GET', url: api('/conversations') })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: api('/drafts/00000000-0000-4000-8000-000000000000/approve'), payload: {} })).statusCode).toBe(401);
  });
});
