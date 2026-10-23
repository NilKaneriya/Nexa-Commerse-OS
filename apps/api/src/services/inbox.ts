import { normalizePhone, ContactError, type Role } from '@nexa/shared';
import { ChannelError, type ChannelRegistry, type MessagingChannel } from '../adapters/messagingChannel.js';
import {
  ungroundedAmounts, type CatalogueProduct, type DraftResult, type GroundingFact, type ReplyDraftProvider,
} from '../adapters/replyDraft.js';
import { withTx, type Db } from '../db/pool.js';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { createLead, findDuplicates, getLeadDetail } from './leads.js';

export interface InboxDeps { db: Db; channels: ChannelRegistry; drafts: ReplyDraftProvider }

const SERVICE_WINDOW_MS = 24 * 3_600_000;

// ---- rows and DTOs -----------------------------------------------------------

interface ConvRow {
  id: string; lead_id: string | null; lead_name: string | null; lead_consent: string | null; channel: string; provider: string;
  customer_name: string; customer_handle: string; status: string; handler: string; handoff_reason: string | null; handoff_at: string | null;
  assigned_to: string | null; assigned_name: string | null; last_message_at: string; last_inbound_at: string | null; created_at: string;
  last_body?: string | null; last_direction?: string | null; pending_draft?: boolean;
}
const mapConv = (r: ConvRow) => ({
  id: r.id, leadId: r.lead_id, leadName: r.lead_name, leadConsent: r.lead_consent, channel: r.channel, provider: r.provider,
  customerName: r.customer_name, customerHandle: r.customer_handle, status: r.status, handler: r.handler,
  handoffReason: r.handoff_reason, handoffAt: r.handoff_at, assignedTo: r.assigned_to, assignedName: r.assigned_name,
  lastMessageAt: r.last_message_at, lastInboundAt: r.last_inbound_at, createdAt: r.created_at,
  lastMessagePreview: r.last_body ? r.last_body.slice(0, 120) : null, lastDirection: r.last_direction ?? null, hasPendingDraft: r.pending_draft ?? false,
  demoMode: r.provider === 'mock',
});

const CONV_SELECT = `
  SELECT c.*, l.name AS lead_name, l.consent_status AS lead_consent, u.display_name AS assigned_name,
    (SELECT m.body FROM messages m WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_body,
    (SELECT m.direction FROM messages m WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_direction,
    EXISTS (SELECT 1 FROM reply_drafts d WHERE d.workspace_id = c.workspace_id AND d.conversation_id = c.id AND d.status = 'pending_approval') AS pending_draft
  FROM conversations c
  LEFT JOIN leads l ON l.workspace_id = c.workspace_id AND l.id = c.lead_id
  LEFT JOIN users u ON u.id = c.assigned_to`;

async function loadConv(db: Db, ws: string, id: string): Promise<ConvRow> {
  const { rows } = await db.query<ConvRow>(`${CONV_SELECT} WHERE c.workspace_id = $1 AND c.id = $2`, [ws, id]);
  if (!rows[0]) throw notFound('Conversation');
  return rows[0];
}

interface DraftRow {
  id: string; conversation_id: string; body: string; original_body: string; provider: string; intent: string; grounding: GroundingFact[];
  flags: string[]; requires_human: boolean; status: string; edited: boolean; created_at: string; message_id: string | null;
}
const mapDraft = (r: DraftRow) => ({
  id: r.id, conversationId: r.conversation_id, body: r.body, originalBody: r.original_body, provider: r.provider, intent: r.intent,
  grounding: r.grounding, flags: r.flags, requiresHuman: r.requires_human, status: r.status, edited: r.edited, createdAt: r.created_at, messageId: r.message_id,
});

// ---- sending rules ---------------------------------------------------------------

export interface SendGuard { allowed: boolean; code?: 'consent_withdrawn' | 'outside_service_window'; message?: string }

/**
 * Consent-aware sending rule.
 *  - A customer who opted out is never messaged.
 *  - Without a recorded opt-in, we may only reply within 24 hours of the customer's last message
 *    (the customer started the conversation). Business-started messages need granted consent.
 */
export function sendGuard(consent: string | null, lastInboundAt: string | Date | null, now = new Date()): SendGuard {
  if (consent === 'withdrawn') return { allowed: false, code: 'consent_withdrawn', message: 'This customer has opted out. Messages to them are blocked.' };
  if (consent !== 'granted') {
    const recent = lastInboundAt !== null && now.getTime() - new Date(lastInboundAt).getTime() <= SERVICE_WINDOW_MS;
    if (!recent) {
      return { allowed: false, code: 'outside_service_window',
        message: 'The customer has not written in the last 24 hours and has not opted in. Record their consent on the lead, or wait for them to message you.' };
    }
  }
  return { allowed: true };
}

function assertCanSend(conv: ConvRow): void {
  const g = sendGuard(conv.lead_consent, conv.last_inbound_at);
  if (!g.allowed) throw new HttpError(409, g.message!, g.code!);
}

async function channelFor(deps: InboxDeps, ws: string, conv: ConvRow): Promise<MessagingChannel> {
  const { rows } = await deps.db.query<{ mode: string }>('SELECT mode FROM integration_status WHERE workspace_id = $1 AND provider = $2', [ws, conv.channel]);
  return deps.channels.forMode(rows[0]?.mode);
}

// ---- reading ---------------------------------------------------------------------

export async function listConversations(db: Db, ws: string, f: { status?: string; q?: string }) {
  const where = ['c.workspace_id = $1'];
  const params: unknown[] = [ws];
  if (f.status === 'needs_human') where.push("c.status = 'needs_human'");
  else if (f.status === 'closed') where.push("c.status = 'closed'");
  else if (f.status === 'open') where.push("c.status <> 'closed'");
  if (f.q) {
    params.push(`%${f.q.replace(/[%_\\]/g, '\\$&')}%`);
    where.push(`(c.customer_name ILIKE $${params.length} OR c.customer_handle ILIKE $${params.length})`);
  }
  const { rows } = await db.query<ConvRow>(
    `${CONV_SELECT} WHERE ${where.join(' AND ')} ORDER BY (c.status = 'needs_human') DESC, c.last_message_at DESC LIMIT 100`, params);
  return rows.map(mapConv);
}

export async function getConversation(db: Db, ws: string, id: string) {
  const conv = await loadConv(db, ws, id);
  const [msgs, draft] = await Promise.all([
    db.query(`SELECT m.id, m.direction, m.sender_type, m.body, m.delivery, m.draft_id, m.created_at, u.display_name AS sender_name
              FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id WHERE m.workspace_id = $1 AND m.conversation_id = $2
              ORDER BY m.created_at ASC, m.id ASC`, [ws, id]),
    db.query<DraftRow>(`SELECT * FROM reply_drafts WHERE workspace_id = $1 AND conversation_id = $2 AND status = 'pending_approval'`, [ws, id]),
  ]);
  const guard = sendGuard(conv.lead_consent, conv.last_inbound_at);
  return {
    conversation: mapConv(conv),
    messages: msgs.rows.map((m) => ({
      id: m.id as string, direction: m.direction as string, senderType: m.sender_type as string, senderName: m.sender_name as string | null,
      body: m.body as string, delivery: m.delivery as string, draftId: m.draft_id as string | null, createdAt: m.created_at as string,
    })),
    pendingDraft: draft.rows[0] ? mapDraft(draft.rows[0]) : null,
    sendGuard: guard,
  };
}

// ---- inbound (simulated in demo mode) ----------------------------------------------

async function insertInbound(db: Db | import('pg').PoolClient, ws: string, convId: string, text: string, providerMessageId: string | null) {
  await db.query(
    `INSERT INTO messages (workspace_id, conversation_id, direction, sender_type, body, delivery, provider_message_id)
     VALUES ($1,$2,'inbound','customer',$3,'received',$4)`, [ws, convId, text, providerMessageId]);
  await db.query(
    `UPDATE conversations SET last_message_at = now(), last_inbound_at = now(), status = CASE WHEN status = 'closed' THEN 'open' ELSE status END
     WHERE workspace_id = $1 AND id = $2`, [ws, convId]);
}

/** Demo only: a customer writes to us. The same function will serve real webhooks once a provider is authorised. */
export async function simulateNewConversation(db: Db, ws: string, input: { customerName: string; phone: string; text: string }, actor: Actor) {
  let handle: string;
  try { handle = normalizePhone(input.phone)!; } catch (e) { if (e instanceof ContactError) throw badRequest(`Phone ${e.message}`); throw e; }
  const lead = (await db.query<{ id: string }>('SELECT id FROM leads WHERE workspace_id = $1 AND phone_norm = $2', [ws, handle])).rows[0];

  const convId = await withTx(db, async (client) => {
    const { rows } = await client.query<{ id: string; lead_id: string | null }>(
      `INSERT INTO conversations (workspace_id, lead_id, channel, provider, customer_name, customer_handle)
       VALUES ($1,$2,'whatsapp','mock',$3,$4)
       ON CONFLICT (workspace_id, channel, customer_handle) DO UPDATE SET lead_id = COALESCE(conversations.lead_id, EXCLUDED.lead_id)
       RETURNING id, lead_id`, [ws, lead?.id ?? null, input.customerName, handle]);
    await insertInbound(client, ws, rows[0]!.id, input.text, null);
    return rows[0]!.id;
  });
  await audit(db, { workspaceId: ws, actor, action: 'conversation.simulated_inbound', entityType: 'conversation', entityId: convId, metadata: { demo: true, newCustomer: true } });
  return getConversation(db, ws, convId);
}

export async function simulateInbound(db: Db, ws: string, convId: string, text: string, actor: Actor) {
  const conv = await loadConv(db, ws, convId);
  if (conv.provider !== 'mock') throw new HttpError(409, 'Only demo conversations can be simulated', 'not_demo');
  await withTx(db, (client) => insertInbound(client, ws, convId, text, null));
  await audit(db, { workspaceId: ws, actor, action: 'conversation.simulated_inbound', entityType: 'conversation', entityId: convId, metadata: { demo: true } });
  return getConversation(db, ws, convId);
}

// ---- handoff -----------------------------------------------------------------------

export async function takeOver(db: Db, ws: string, convId: string, reason: string, actor: Actor) {
  const conv = await loadConv(db, ws, convId);
  await db.query(
    `UPDATE conversations SET handler = 'human', assigned_to = $3, status = 'open', handoff_reason = COALESCE(handoff_reason, $4), handoff_at = COALESCE(handoff_at, now())
     WHERE workspace_id = $1 AND id = $2`, [ws, convId, actor.userId ?? null, reason]);
  await audit(db, { workspaceId: ws, actor, action: 'conversation.taken_over', entityType: 'conversation', entityId: convId, metadata: { previousStatus: conv.status, reason } });
  return getConversation(db, ws, convId);
}

export async function requestHuman(db: Db, ws: string, convId: string, reason: string, actor: Actor, by: 'user' | 'draft_provider' = 'user') {
  await loadConv(db, ws, convId);
  await db.query(
    `UPDATE conversations SET status = 'needs_human', handler = 'human', assigned_to = NULL, handoff_reason = $3, handoff_at = now()
     WHERE workspace_id = $1 AND id = $2`, [ws, convId, reason]);
  await audit(db, { workspaceId: ws, actor, action: 'conversation.handoff_requested', entityType: 'conversation', entityId: convId, metadata: { reason, by } });
  return getConversation(db, ws, convId);
}

export async function returnToAssistant(db: Db, ws: string, convId: string, actor: Actor) {
  await loadConv(db, ws, convId);
  await db.query(
    `UPDATE conversations SET handler = 'assistant', assigned_to = NULL, status = 'open', handoff_reason = NULL, handoff_at = NULL WHERE workspace_id = $1 AND id = $2`, [ws, convId]);
  await audit(db, { workspaceId: ws, actor, action: 'conversation.returned_to_assistant', entityType: 'conversation', entityId: convId });
  return getConversation(db, ws, convId);
}

export async function setConversationClosed(db: Db, ws: string, convId: string, closed: boolean, actor: Actor) {
  await loadConv(db, ws, convId);
  await db.query(`UPDATE conversations SET status = $3 WHERE workspace_id = $1 AND id = $2`, [ws, convId, closed ? 'closed' : 'open']);
  await audit(db, { workspaceId: ws, actor, action: closed ? 'conversation.closed' : 'conversation.reopened', entityType: 'conversation', entityId: convId });
  return getConversation(db, ws, convId);
}

// ---- lead association ------------------------------------------------------------------

const SOURCE_FOR_CHANNEL: Record<string, 'whatsapp' | 'instagram' | 'website_form'> = { whatsapp: 'whatsapp', instagram: 'instagram', web_chat: 'website_form' };

/** Links the conversation to an existing lead with the same phone, or creates one. Consent is NOT assumed. */
export async function leadFromConversation(db: Db, ws: string, convId: string, actor: Actor) {
  const conv = await loadConv(db, ws, convId);
  if (conv.lead_id) return { linked: true as const, lead: (await getLeadDetail(db, ws, conv.lead_id)).lead };
  if (conv.channel !== 'whatsapp') throw badRequest('Only WhatsApp conversations carry a phone number. Add this lead from the Leads page.');

  const phoneNorm = conv.customer_handle;
  const existing = (await findDuplicates(db, ws, phoneNorm, null))[0];
  let leadId: string;
  let linked = false;
  if (existing) { leadId = existing.id; linked = true; }
  else {
    const lead = await createLead(db, ws, {
      name: conv.customer_name, phone: conv.customer_handle, source: SOURCE_FOR_CHANNEL[conv.channel] ?? 'other', consentStatus: 'unknown',
      consentNote: 'Customer started the conversation. No marketing opt-in recorded.',
    }, actor, { createdVia: 'inbox' });
    leadId = lead.id;
  }
  await db.query('UPDATE conversations SET lead_id = $3 WHERE workspace_id = $1 AND id = $2', [ws, convId, leadId]);
  await audit(db, { workspaceId: ws, actor, action: linked ? 'conversation.linked_to_lead' : 'conversation.lead_created', entityType: 'conversation', entityId: convId, metadata: { leadId } });
  return { linked, lead: (await getLeadDetail(db, ws, leadId)).lead };
}

// ---- reply drafts ----------------------------------------------------------------------

async function loadCatalogue(db: Db, ws: string): Promise<CatalogueProduct[]> {
  // Archived and rejected products are never offered to customers. No costs, margins or suppliers are selected.
  const { rows } = await db.query(
    `SELECT id, sku, name, category, description, selling_price_aed, status FROM products
     WHERE workspace_id = $1 AND archived_at IS NULL AND status <> 'rejected' ORDER BY name`, [ws]);
  return rows.map((r) => ({ id: r.id as string, sku: r.sku as string, name: r.name as string, category: r.category as string | null,
    description: r.description as string | null, priceAed: r.selling_price_aed as number, status: r.status as string }));
}

export async function generateDraft(deps: InboxDeps, ws: string, convId: string, actor: Actor) {
  const { db } = deps;
  const conv = await loadConv(db, ws, convId);
  if (conv.status === 'closed') throw new HttpError(409, 'Reopen the conversation before drafting a reply', 'conversation_closed');
  const [msgs, catalogue, workspace, lead] = await Promise.all([
    db.query(`SELECT direction, body FROM messages WHERE workspace_id = $1 AND conversation_id = $2 ORDER BY created_at ASC, id ASC`, [ws, convId]),
    loadCatalogue(db, ws),
    db.query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [ws]),
    conv.lead_id ? db.query<{ product_interest_id: string | null }>('SELECT product_interest_id FROM leads WHERE workspace_id = $1 AND id = $2', [ws, conv.lead_id]) : Promise.resolve({ rows: [] }),
  ]);
  if (!msgs.rows.some((m) => m.direction === 'inbound')) throw new HttpError(409, 'There is no customer message to reply to yet', 'nothing_to_reply_to');

  const result: DraftResult = await deps.drafts.draft({
    businessName: workspace.rows[0]!.name, customerName: conv.customer_name,
    messages: msgs.rows.map((m) => ({ direction: m.direction as 'inbound' | 'outbound', body: m.body as string })),
    productInterestId: lead.rows[0]?.product_interest_id ?? null, catalogue,
  });

  const draft = await withTx(db, async (client) => {
    await client.query(`UPDATE reply_drafts SET status = 'superseded' WHERE workspace_id = $1 AND conversation_id = $2 AND status = 'pending_approval'`, [ws, convId]);
    const { rows } = await client.query<DraftRow>(
      `INSERT INTO reply_drafts (workspace_id, conversation_id, body, original_body, provider, intent, grounding, flags, requires_human, created_by)
       VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [ws, convId, result.text, result.provider, result.intent, JSON.stringify(result.grounding), JSON.stringify(result.flags), result.requiresHuman, actor.userId ?? null]);
    return rows[0]!;
  });
  await audit(db, { workspaceId: ws, actor, action: 'draft.generated', entityType: 'conversation', entityId: convId,
    metadata: { draftId: draft.id, intent: result.intent, requiresHuman: result.requiresHuman, provider: result.provider, groundedFacts: result.grounding.length } });

  const humanOwned = conv.handler === 'human' && (conv.assigned_to !== null || conv.status === 'needs_human');
  if (result.requiresHuman && !humanOwned) await requestHuman(db, ws, convId, result.handoffReason ?? 'Needs a person', actor, 'draft_provider');
  return mapDraft(draft);
}

export async function rejectDraft(db: Db, ws: string, draftId: string, actor: Actor) {
  const { rows } = await db.query<DraftRow>(
    `UPDATE reply_drafts SET status = 'rejected', decided_by = $3, decided_at = now() WHERE workspace_id = $1 AND id = $2 AND status = 'pending_approval' RETURNING *`,
    [ws, draftId, actor.userId ?? null]);
  if (!rows[0]) {
    const exists = await db.query('SELECT 1 FROM reply_drafts WHERE workspace_id = $1 AND id = $2', [ws, draftId]);
    if (!exists.rows[0]) throw notFound('Draft');
    throw new HttpError(409, 'This draft is no longer waiting for approval', 'draft_not_pending');
  }
  await audit(db, { workspaceId: ws, actor, action: 'draft.rejected', entityType: 'conversation', entityId: rows[0].conversation_id, metadata: { draftId } });
  return mapDraft(rows[0]);
}

// ---- checking and sending ----------------------------------------------------------------

/**
 * Factual-grounding gate for anything about to be sent. Every AED amount must equal a CURRENT catalogue price
 * (for an unedited draft: a price of one of the products it was grounded on). Foreign-currency amounts are never allowed.
 * Admins and owners may override, and the override is audited.
 */
async function checkAmounts(db: Db, ws: string, text: string, scopeProductIds: string[] | null, override: boolean, role: Role, actor: Actor, convId: string): Promise<void> {
  const prices = (await db.query<{ selling_price_aed: number }>(
    `SELECT selling_price_aed FROM products WHERE workspace_id = $1 AND archived_at IS NULL AND status <> 'rejected'
     ${scopeProductIds ? 'AND id = ANY($2::uuid[])' : ''}`, scopeProductIds ? [ws, scopeProductIds] : [ws])).rows.map((r) => r.selling_price_aed);
  const { amounts, foreignCurrency } = ungroundedAmounts(text, prices);
  if (amounts.length === 0 && !foreignCurrency) return;

  const what = [...amounts.map((a) => `AED ${a.toFixed(2)}`), ...(foreignCurrency ? ['an amount in a foreign currency'] : [])].join(', ');
  if (override) {
    if (role !== 'admin' && role !== 'owner') throw forbidden('Only an admin or owner can override the price check');
    await audit(db, { workspaceId: ws, actor, action: 'message.price_check_overridden', entityType: 'conversation', entityId: convId, metadata: { amounts, foreignCurrency } });
    return;
  }
  throw new HttpError(422, `The message mentions ${what}, which is not a current catalogue price. Fix the text, or ask an admin to override.`, 'ungrounded_price', { amounts, foreignCurrency });
}

async function deliver(deps: InboxDeps, ws: string, conv: ConvRow, text: string, opts: { draftId: string | null; actor: Actor; idempotencyKey: string }) {
  const channel = await channelFor(deps, ws, conv);
  try {
    const sent = await channel.send({ conversationId: conv.id, to: conv.customer_handle, text, idempotencyKey: opts.idempotencyKey });
    const { rows } = await deps.db.query<{ id: string }>(
      `INSERT INTO messages (workspace_id, conversation_id, direction, sender_type, sender_user_id, body, delivery, provider_message_id, draft_id)
       VALUES ($1,$2,'outbound','team',$3,$4,$5,$6,$7) RETURNING id`,
      [ws, conv.id, opts.actor.userId ?? null, text, sent.delivery, sent.providerMessageId, opts.draftId]);
    await deps.db.query('UPDATE conversations SET last_message_at = now() WHERE workspace_id = $1 AND id = $2', [ws, conv.id]);
    await audit(deps.db, { workspaceId: ws, actor: opts.actor, action: 'message.sent', entityType: 'conversation', entityId: conv.id,
      metadata: { messageId: rows[0]!.id, delivery: sent.delivery, channel: channel.name, via: opts.draftId ? 'approved_draft' : 'manual', draftId: opts.draftId } });
    return { messageId: rows[0]!.id, delivery: sent.delivery };
  } catch (e) {
    if (e instanceof ChannelError) {
      await audit(deps.db, { workspaceId: ws, actor: opts.actor, action: 'message.send_failed', entityType: 'conversation', entityId: conv.id, metadata: { code: e.code, channel: channel.name } });
      const safe = e.code === 'send_failed' ? 'The messaging provider did not accept the message. Nothing was sent. Try again.' : e.message;
      throw new HttpError(502, safe, 'channel_error');
    }
    throw e;
  }
}

export async function sendDirect(deps: InboxDeps, ws: string, convId: string, text: string, override: boolean, role: Role, actor: Actor) {
  const conv = await loadConv(deps.db, ws, convId);
  if (conv.status === 'closed') throw new HttpError(409, 'Reopen the conversation before sending', 'conversation_closed');
  assertCanSend(conv);
  await checkAmounts(deps.db, ws, text, null, override, role, actor, convId);
  const out = await deliver(deps, ws, conv, text, { draftId: null, actor, idempotencyKey: `manual-${convId}-${Date.now()}-${Math.random()}` });
  return { ...out, conversation: (await getConversation(deps.db, ws, convId)) };
}

/** Human approval step. The draft is only ever sent here, by a person, after the checks pass. */
export async function approveDraft(deps: InboxDeps, ws: string, draftId: string, input: { text?: string; overridePriceCheck: boolean }, role: Role, actor: Actor) {
  const { db } = deps;
  const { rows: found } = await db.query<DraftRow>('SELECT * FROM reply_drafts WHERE workspace_id = $1 AND id = $2', [ws, draftId]);
  const draft = found[0];
  if (!draft) throw notFound('Draft');
  if (draft.status !== 'pending_approval') throw new HttpError(409, 'This draft is no longer waiting for approval', 'draft_not_pending');

  const conv = await loadConv(db, ws, draft.conversation_id);
  if (conv.status === 'closed') throw new HttpError(409, 'Reopen the conversation before sending', 'conversation_closed');
  assertCanSend(conv);

  const finalText = input.text ?? draft.body;
  const edited = finalText !== draft.original_body;
  const productIds = [...new Set(draft.grounding.filter((g) => g.productId).map((g) => g.productId as string))];

  if (!edited) {
    // The prices in the draft must still be today's prices, and the products must still be sellable.
    const current = await db.query<{ id: string; selling_price_aed: number }>(
      `SELECT id, selling_price_aed FROM products WHERE workspace_id = $1 AND archived_at IS NULL AND status <> 'rejected' AND id = ANY($2::uuid[])`, [ws, productIds]);
    const byId = new Map(current.rows.map((r) => [r.id, r.selling_price_aed]));
    const changes = draft.grounding.filter((g) => g.type === 'product_price' && byId.get(g.productId!) !== g.value)
      .map((g) => ({ sku: g.sku, draftPrice: g.value, currentPrice: byId.get(g.productId!) ?? null }));
    const gone = productIds.filter((id) => !byId.has(id));
    if (changes.length || gone.length) {
      throw conflict('A price or product changed since this draft was written. Generate a new draft.', { changes }, 'stale_draft');
    }
  }
  await checkAmounts(db, ws, finalText, edited ? null : productIds, input.overridePriceCheck, role, actor, conv.id);

  // Claim the draft atomically so a double click can never send twice.
  const claimed = await db.query<DraftRow>(
    `UPDATE reply_drafts SET status = 'sent', body = $3, edited = $4, decided_by = $5, decided_at = now()
     WHERE workspace_id = $1 AND id = $2 AND status = 'pending_approval' RETURNING *`,
    [ws, draftId, finalText, edited, actor.userId ?? null]);
  if (!claimed.rows[0]) throw new HttpError(409, 'This draft is no longer waiting for approval', 'draft_not_pending');

  try {
    const out = await deliver(deps, ws, conv, finalText, { draftId, actor, idempotencyKey: `draft-${draftId}` });
    await db.query('UPDATE reply_drafts SET message_id = $3 WHERE workspace_id = $1 AND id = $2', [ws, draftId, out.messageId]);
    await audit(db, { workspaceId: ws, actor, action: 'draft.approved', entityType: 'conversation', entityId: conv.id,
      metadata: { draftId, edited, requiresHuman: draft.requires_human, intent: draft.intent } });
    return { draft: mapDraft({ ...claimed.rows[0], message_id: out.messageId }), delivery: out.delivery, conversation: await getConversation(db, ws, conv.id) };
  } catch (e) {
    // Nothing was sent: put the draft back so the person can try again.
    try {
      await db.query(`UPDATE reply_drafts SET status = 'pending_approval', decided_by = NULL, decided_at = NULL WHERE workspace_id = $1 AND id = $2`, [ws, draftId]);
    } catch { await db.query(`UPDATE reply_drafts SET status = 'superseded' WHERE workspace_id = $1 AND id = $2`, [ws, draftId]); }
    throw e;
  }
}
