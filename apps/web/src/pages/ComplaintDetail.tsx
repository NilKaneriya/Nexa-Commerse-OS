import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, errMessage, fmtDateTime } from '../api';
import { useAuth, useWs } from '../auth';
import type { ComplaintDetailResponse, Member } from '../types';
import { Async, ComplaintBadge, EVENT_LABEL, Notice, SeverityDot, useAsync } from '../ui';

const NEXT: Record<string, string[]> = { open: ['investigating', 'resolved', 'closed'], investigating: ['open', 'resolved', 'closed'], resolved: ['investigating', 'closed'], closed: [] };

export function ComplaintDetail() {
  const { id = '' } = useParams();
  const ws = useWs();
  const { can } = useAuth();
  const state = useAsync(() => api<ComplaintDetailResponse>(`${ws}/complaints/${id}`), [ws, id]);
  const members = useAsync(() => api<{ members: Member[] }>(`${ws}/operations/members`), [ws]);
  const [resolution, setResolution] = useState('');
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function call(method: 'PATCH' | 'POST', path: string, body: unknown, ok: string) {
    setBusy(true); setMsg(null);
    try { await api(`${ws}/complaints/${id}${path}`, { method, body }); setMsg({ kind: 'success', text: ok }); state.reload(); return true; }
    catch (e) { setMsg({ kind: 'error', text: errMessage(e) }); return false; }
    finally { setBusy(false); }
  }

  return (
    <Async state={state}>
      {({ complaint: c, history }) => (
        <>
          <p><Link to="/returns?tab=complaints">← Complaints</Link></p>
          <div className="row wrap"><h1>{c.subject}</h1><ComplaintBadge status={c.status} /><SeverityDot severity={c.severity} /></div>
          <p className="muted">{c.category} · opened {fmtDateTime(c.createdAt)}{c.createdBy ? ` by ${c.createdBy}` : ''}{c.orderId && <> · order <Link to={`/orders/${c.orderId}`}>{c.orderNumber}</Link></>}</p>
          {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
          <div className="grid two">
            <section className="card">
              <h2>What happened</h2>
              <p>{c.description}</p>
              {c.resolution && <p><strong>Resolution:</strong> {c.resolution}</p>}
              <label>Owner
                <select aria-label="Owner" disabled={!can('write') || busy} value={c.assignedTo ?? ''} onChange={(e) => call('PATCH', '', { assignedTo: e.target.value || null }, 'Owner updated.')}>
                  <option value="">Unassigned</option>{(members.data?.members ?? []).map((m) => <option key={m.id} value={m.id}>{m.name} ({m.role})</option>)}
                </select></label>
              <label>Severity
                <select aria-label="Severity" disabled={!can('write') || busy} value={c.severity} onChange={(e) => call('PATCH', '', { severity: e.target.value }, 'Severity updated.')}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
            </section>
            <section className="card actions-card">
              <h2>Move it forward</h2>
              {!can('write') ? <p className="muted">You have read-only access.</p> : NEXT[c.status]!.length === 0 ? <p className="muted">This complaint is closed.</p> : (
                <div className="form">
                  <label>Resolution (required to resolve or close)<input aria-label="Resolution" value={resolution} onChange={(e) => setResolution(e.target.value)} placeholder={c.resolution ?? 'What was done for the customer'} /></label>
                  <div className="row wrap">
                    {NEXT[c.status]!.map((s) => {
                      const needs = s === 'resolved' || s === 'closed';
                      const text = resolution.trim() || c.resolution || '';
                      return (
                        <button key={s} disabled={busy || (needs && text.length < 3) || (s === 'closed' && !can('admin'))} title={s === 'closed' && !can('admin') ? 'Only an admin or owner can close a complaint' : undefined}
                          onClick={async () => { if (await call('PATCH', '', needs ? { status: s, resolution: text } : { status: s }, `Complaint is now ${s}.`)) setResolution(''); }}>
                          {s === 'investigating' ? 'Start investigating' : s === 'open' ? 'Reopen' : s === 'resolved' ? 'Mark resolved' : 'Close'}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          </div>
          <section className="card">
            <h2>Notes and history</h2>
            {can('write') && (
              <form className="row wrap" onSubmit={async (e) => { e.preventDefault(); if (await call('POST', '/notes', { note }, 'Note added.')) setNote(''); }}>
                <label className="grow">Add a note<input aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} /></label>
                <button disabled={busy || !note.trim()}>Add note</button>
              </form>
            )}
            <ul className="list">{history.map((h) => <li key={h.id}><span>{EVENT_LABEL[h.event] ?? h.event}{h.to ? <> → <strong>{h.to}</strong></> : null}{h.note && <div className="muted small">{h.note}</div>}</span><span className="muted small">{h.actor} · {fmtDateTime(h.at)}</span></li>)}</ul>
          </section>
        </>
      )}
    </Async>
  );
}
