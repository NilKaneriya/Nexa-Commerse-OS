import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiError, errMessage, fmtDateTime } from '../api';
import { useAuth, useWs } from '../auth';
import type { Conversation, ConversationDetail, Draft, HistoryEvent } from '../types';
import { Async, ConsentBadge, Empty, Notice, useAsync } from '../ui';

type Filter = 'open' | 'needs_human' | 'closed' | 'all';

const FLAG_TEXT = (flag: string): string => {
  if (flag.startsWith('product_not_yet_approved:')) return `${flag.split(':')[1]} is not yet approved for sale. Check it is available before sending.`;
  return ({
    multiple_products_matched: 'More than one product matched, so the customer is asked which one they mean.',
    product_not_identified: 'The product could not be identified, so no price is quoted.',
    product_taken_from_lead_interest: 'The product comes from the lead\'s "interested in" field, not from the customer\'s words.',
    no_description_on_file: 'This product has no description on file, so none is included.',
    language_not_supported: 'The message is in a language the draft provider cannot read. A person must reply.',
    request_not_understood: 'The request was not understood. A person must reply.',
  } as Record<string, string>)[flag] ?? flag;
};

const ACTION_TEXT: Record<string, string> = {
  'conversation.simulated_inbound': 'Customer message simulated (demo)', 'draft.generated': 'Reply draft generated', 'draft.approved': 'Draft approved by a person',
  'draft.rejected': 'Draft rejected', 'message.sent': 'Message sent (simulated)', 'message.send_failed': 'Sending failed', 'message.price_check_overridden': 'Price check overridden by an admin',
  'conversation.handoff_requested': 'Handed to a person', 'conversation.taken_over': 'Taken over', 'conversation.returned_to_assistant': 'Returned to the assistant',
  'conversation.closed': 'Closed', 'conversation.reopened': 'Reopened', 'conversation.lead_created': 'Lead created from conversation', 'conversation.linked_to_lead': 'Linked to a lead',
};

export function Inbox() {
  const ws = useWs();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const selected = params.get('c');
  const [filter, setFilter] = useState<Filter>('open');
  const [search, setSearch] = useState('');
  const [showNew, setShowNew] = useState(false);
  const list = useAsync(() => api<{ conversations: Conversation[] }>(`${ws}/conversations?status=${filter}${search.trim() ? `&q=${encodeURIComponent(search.trim())}` : ''}`), [ws, filter, search]);
  const select = (id: string | null) => { const p = new URLSearchParams(params); if (id) p.set('c', id); else p.delete('c'); setParams(p); };

  return (
    <>
      <div className="page-header"><div><h1>Inbox</h1><p className="page-desc">Customer conversations. Replies are drafted from your catalogue and need a person to approve them.</p></div>
        {can('write') && <button onClick={() => setShowNew((s) => !s)}>{showNew ? 'Close' : 'Simulate a new customer (demo)'}</button>}
      </div>
      <div className="notice warn demo-banner"><strong>DEMO MODE.</strong> Conversations are simulated and replies are accepted by a mock channel only. Nothing is sent to a real customer. WhatsApp stays in demo mode until an authorised provider is configured.</div>
      {showNew && <NewCustomer onDone={(id) => { setShowNew(false); list.reload(); select(id); }} />}
      <div className="inbox">
        <aside className="inbox-list">
          <div className="row wrap">
            <label className="inline-label">Show
              <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
                <option value="open">Open</option><option value="needs_human">Needs a person</option><option value="closed">Closed</option><option value="all">All</option>
              </select></label>
            <input type="search" aria-label="Search conversations" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <Async state={list}>
            {({ conversations }) => conversations.length === 0 ? <Empty>No conversations here.</Empty> : (
              <ul className="conv-list">{conversations.map((c) => (
                <li key={c.id}>
                  <button className={`conv ${selected === c.id ? 'active' : ''}`} onClick={() => select(c.id)} aria-label={`Open conversation with ${c.customerName}`}>
                    <div className="row between"><strong>{c.customerName}</strong><span className="muted small">{fmtDateTime(c.lastMessageAt)}</span></div>
                    <div className="muted small clip">{c.lastDirection === 'outbound' ? 'You: ' : ''}{c.lastMessagePreview}</div>
                    <div className="row wrap">
                      {c.status === 'needs_human' && <span className="badge consent-requested">Needs a person</span>}
                      {c.handler === 'human' && c.status === 'open' && <span className="badge">Human: {c.assignedName ?? 'unassigned'}</span>}
                      {c.hasPendingDraft && <span className="badge q-estimate">Draft ready</span>}
                      {c.status === 'closed' && <span className="badge">Closed</span>}
                    </div>
                  </button>
                </li>
              ))}</ul>
            )}
          </Async>
        </aside>
        <section className="inbox-thread">
          {selected ? <Thread key={selected} id={selected} onChanged={list.reload} /> : <Empty>Choose a conversation on the left.</Empty>}
        </section>
      </div>
    </>
  );
}

function NewCustomer({ onDone }: { onDone: (id: string) => void }) {
  const ws = useWs();
  const [f, setF] = useState({ customerName: '', phone: '', text: '' });
  const [err, setErr] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    try { const r = await api<ConversationDetail>(`${ws}/conversations/demo`, { method: 'POST', body: f }); onDone(r.conversation.id); }
    catch (e2) { setErr(errMessage(e2)); }
  }
  return (
    <form className="card form" onSubmit={submit}>
      <h2>Simulate a new customer (demo)</h2>
      <p className="muted small">Pretend a customer wrote to you on WhatsApp. If the phone number matches a lead, the conversation is linked to it automatically.</p>
      {err && <Notice kind="error">{err}</Notice>}
      <label>Customer name<input required value={f.customerName} onChange={(e) => setF({ ...f, customerName: e.target.value })} maxLength={200} /></label>
      <label>Phone<input required value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} placeholder="050 123 4567" maxLength={40} /></label>
      <label>Their message<textarea required rows={2} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} maxLength={2000} /></label>
      <button className="primary">Start conversation</button>
    </form>
  );
}

function Thread({ id, onChanged }: { id: string; onChanged: () => void }) {
  const ws = useWs();
  const { can, role } = useAuth();
  const state = useAsync(() => api<ConversationDetail>(`${ws}/conversations/${id}`), [ws, id]);
  const history = useAsync(() => api<{ events: HistoryEvent[] }>(`${ws}/conversations/${id}/history`), [ws, id]);
  const [flash, setFlash] = useState<{ kind: 'success' | 'error'; text: string; code?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [compose, setCompose] = useState('');
  const [simText, setSimText] = useState('');
  const [reason, setReason] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [override, setOverride] = useState(false);
  const canOverride = role === 'admin' || role === 'owner';

  const refresh = () => { state.reload(); history.reload(); onChanged(); };
  async function act(path: string, body?: unknown, ok?: string): Promise<boolean> {
    setBusy(true); setFlash(null);
    try { await api(`${ws}${path}`, { method: 'POST', body }); if (ok) setFlash({ kind: 'success', text: ok }); refresh(); return true; }
    catch (e) { setFlash({ kind: 'error', text: errMessage(e), code: e instanceof ApiError ? (e.body as { error?: string })?.error : undefined }); refresh(); return false; }
    finally { setBusy(false); }
  }

  return (
    <Async state={state}>
      {(d) => {
        const c = d.conversation;
        const closed = c.status === 'closed';
        return (
          <>
            <div className="thread-head">
              <div>
                <h2>{c.customerName} <span className="muted small">{c.customerHandle}</span></h2>
                <div className="row wrap">
                  {c.demoMode && <span className="badge mode-mock">DEMO MODE</span>}
                  {c.leadId ? <><Link to={`/leads/${c.leadId}`}>Lead: {c.leadName}</Link>{c.leadConsent && <ConsentBadge consent={c.leadConsent} />}</> : <span className="muted small">No lead linked</span>}
                </div>
              </div>
              {can('write') && (
                <div className="row wrap">
                  {!c.leadId && <button disabled={busy} onClick={() => act(`/conversations/${id}/lead`, undefined, 'Lead created and linked.')}>Create lead</button>}
                  {c.handler === 'assistant' || c.assignedTo === null ? <button disabled={busy} onClick={() => act(`/conversations/${id}/take-over`, {}, 'You have taken over this conversation.')}>Take over</button> : null}
                  {c.handler === 'human' && <button disabled={busy} onClick={() => act(`/conversations/${id}/return-to-assistant`, undefined, 'Returned to the assistant.')}>Return to assistant</button>}
                  {closed ? <button disabled={busy} onClick={() => act(`/conversations/${id}/reopen`, undefined, 'Conversation reopened.')}>Reopen</button>
                    : <button disabled={busy} onClick={() => act(`/conversations/${id}/close`, undefined, 'Conversation closed.')}>Close</button>}
                </div>
              )}
            </div>

            {c.status === 'needs_human' && <Notice kind="info"><strong>Needs a person.</strong> {c.handoffReason} Nobody has taken it over yet.</Notice>}
            {c.handler === 'human' && c.status === 'open' && <Notice kind="info">Handled by {c.assignedName ?? 'a team member'}{c.handoffReason ? `: ${c.handoffReason}` : ''}</Notice>}
            {flash && <Notice kind={flash.kind}>{flash.text}</Notice>}

            <div className="messages" role="log" aria-label="Messages">
              {d.messages.map((m) => (
                <div key={m.id} className={`bubble ${m.direction}`}>
                  <div>{m.body}</div>
                  <div className="meta">{m.direction === 'inbound' ? c.customerName : m.senderName ?? 'Team'} · {fmtDateTime(m.createdAt)}{m.delivery === 'simulated' && <span className="badge mode-mock"> Simulated</span>}</div>
                </div>
              ))}
            </div>

            {can('write') && !closed && (
              <>
                <DraftPanel detail={d} busy={busy} canOverride={canOverride} onGenerate={() => act(`/conversations/${id}/draft`, undefined, 'Draft generated. Read it, edit it if needed, then approve it.')}
                  onReject={(draftId) => act(`/drafts/${draftId}/reject`, undefined, 'Draft rejected.')}
                  onApprove={(draftId, text, overridePriceCheck) => act(`/drafts/${draftId}/approve`, { text, overridePriceCheck }, 'Approved and sent (simulated).')} flash={flash} />
                <form className="compose" onSubmit={async (e) => { e.preventDefault(); if (await act(`/conversations/${id}/messages`, { text: compose, overridePriceCheck: override }, 'Message sent (simulated).')) { setCompose(''); setOverride(false); } }}>
                  <label>Write your own reply
                    <textarea rows={2} value={compose} disabled={!d.sendGuard.allowed} onChange={(e) => setCompose(e.target.value)} maxLength={2000} placeholder="Type a message" /></label>
                  {!d.sendGuard.allowed && <Notice kind="error">{d.sendGuard.message}</Notice>}
                  {canOverride && flash?.code === 'ungrounded_price' && <label className="inline-label"><input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} /> Override the price check (audited)</label>}
                  <button className="primary" disabled={busy || !compose.trim() || !d.sendGuard.allowed}>Send message (simulated)</button>
                </form>
                <form className="compose demo" onSubmit={async (e) => { e.preventDefault(); if (await act(`/conversations/${id}/simulate-inbound`, { text: simText }, 'Customer message simulated.')) setSimText(''); }}>
                  <label>Simulate the customer replying (demo)
                    <input value={simText} onChange={(e) => setSimText(e.target.value)} maxLength={2000} placeholder="What would the customer say?" /></label>
                  <button disabled={busy || !simText.trim()}>Simulate customer message</button>
                </form>
                <form className="compose" onSubmit={async (e) => { e.preventDefault(); if (await act(`/conversations/${id}/request-human`, { reason }, 'Handed to a person.')) setReason(''); }}>
                  <label>Ask a person to take this over<input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason, for example: VIP customer" maxLength={300} /></label>
                  <button disabled={busy || reason.trim().length < 3}>Hand to a person</button>
                </form>
              </>
            )}
            {closed && <Notice kind="info">This conversation is closed. Reopen it to reply.</Notice>}

            <div className="row"><button className="link" onClick={() => setShowHistory((s) => !s)}>{showHistory ? 'Hide history' : 'Show history'}</button></div>
            {showHistory && (
              <Async state={history}>
                {({ events }) => events.length === 0 ? <Empty>No history.</Empty> : (
                  <ul className="list">{events.map((e) => (
                    <li key={e.id}><strong>{ACTION_TEXT[e.action] ?? e.action}</strong><span className="muted small">{e.actor} · {fmtDateTime(e.createdAt)}</span></li>
                  ))}</ul>
                )}
              </Async>
            )}
          </>
        );
      }}
    </Async>
  );
}

function DraftPanel({ detail, busy, canOverride, flash, onGenerate, onReject, onApprove }: {
  detail: ConversationDetail; busy: boolean; canOverride: boolean; flash: { code?: string } | null;
  onGenerate: () => void; onReject: (id: string) => void; onApprove: (id: string, text: string | undefined, override: boolean) => void;
}) {
  const draft = detail.pendingDraft;
  if (!draft) {
    return (
      <section className="card draft">
        <h3>Reply draft</h3>
        <p className="muted small">A draft uses only your catalogue (product names and prices from the database). It is never sent until a person approves it.</p>
        <button className="primary" disabled={busy} onClick={onGenerate}>Generate reply draft</button>
      </section>
    );
  }
  return <DraftCard key={draft.id} draft={draft} busy={busy} canOverride={canOverride} showOverride={flash?.code === 'ungrounded_price'} onGenerate={onGenerate} onReject={onReject} onApprove={onApprove} blocked={!detail.sendGuard.allowed} />;
}

function DraftCard({ draft, busy, canOverride, showOverride, blocked, onGenerate, onReject, onApprove }: {
  draft: Draft; busy: boolean; canOverride: boolean; showOverride: boolean; blocked: boolean;
  onGenerate: () => void; onReject: (id: string) => void; onApprove: (id: string, text: string | undefined, override: boolean) => void;
}) {
  const [text, setText] = useState(draft.body);
  const [override, setOverride] = useState(false);
  useEffect(() => setText(draft.body), [draft.body]);
  const edited = text !== draft.originalBody;
  return (
    <section className="card draft">
      <h3>Reply draft <span className="badge q-estimate">Needs your approval</span></h3>
      {draft.requiresHuman && <Notice kind="info"><strong>This is a holding reply.</strong> The system has no data to answer this question, so a person must follow up.</Notice>}
      <label>Draft (you can edit it)
        <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} /></label>
      {edited && <p className="muted small">You edited the draft. Any AED amount must still match a current catalogue price.</p>}

      <details open>
        <summary>Facts this draft is based on ({draft.grounding.length})</summary>
        {draft.grounding.length === 0 ? <p className="muted small">None. The draft states no product facts or prices.</p> : (
          <table><thead><tr><th>Fact</th><th>Value</th><th>Source</th></tr></thead>
            <tbody>{draft.grounding.map((g, i) => <tr key={i}><td>{g.type.replace('_', ' ')}{g.sku ? ` (${g.sku})` : ''}</td><td>{g.type === 'product_price' ? `AED ${Number(g.value).toFixed(2)}` : String(g.value)}</td><td className="muted small">{g.source}</td></tr>)}</tbody></table>
        )}
      </details>
      {draft.flags.length > 0 && <ul className="caveats">{draft.flags.map((f) => <li key={f}>{FLAG_TEXT(f)}</li>)}</ul>}

      {showOverride && canOverride && <label className="inline-label"><input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} /> Override the price check (audited)</label>}
      <div className="row wrap">
        <button className="primary" disabled={busy || blocked || !text.trim()} onClick={() => onApprove(draft.id, edited ? text : undefined, override)}>Approve and send (simulated)</button>
        <button disabled={busy} onClick={() => onReject(draft.id)}>Reject draft</button>
        <button disabled={busy} onClick={onGenerate}>Generate a new draft</button>
      </div>
      {blocked && <p className="muted small">Sending is blocked for this customer. See the message below.</p>}
    </section>
  );
}
