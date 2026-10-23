import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, errMessage, fmtDateTime, money } from '../api';
import { useAuth, useWs } from '../auth';
import type { Member, ReturnDetailResponse } from '../types';
import { Async, EVENT_LABEL, Notice, OpsDemoBanner, ReturnBadge, useAsync } from '../ui';

export function ReturnDetail() {
  const { id = '' } = useParams();
  const ws = useWs();
  const { can } = useAuth();
  const state = useAsync(() => api<ReturnDetailResponse>(`${ws}/returns/${id}`), [ws, id]);
  const members = useAsync(() => api<{ members: Member[] }>(`${ws}/operations/members`), [ws]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [note, setNote] = useState('');
  const [restock, setRestock] = useState(false);

  async function act(path: string, body: unknown, ok: string) {
    setBusy(true); setMsg(null);
    try { await api(`${ws}/returns/${id}/${path}`, { method: 'POST', body }); setMsg({ kind: 'success', text: ok }); setNote(''); }
    catch (e) { setMsg({ kind: 'error', text: errMessage(e) }); }
    finally { setBusy(false); state.reload(); }
  }
  async function assign(userId: string) {
    setMsg(null);
    try { await api(`${ws}/returns/${id}/assign`, { method: 'PATCH', body: { userId: userId || null } }); state.reload(); }
    catch (e) { setMsg({ kind: 'error', text: errMessage(e) }); }
  }

  return (
    <Async state={state}>
      {(d) => {
        const r = d.return;
        const admin = can('admin');
        return (
          <>
            <p><Link to="/returns">← Returns</Link></p>
            <div className="row wrap"><h1>Return for {r.orderNumber}</h1><ReturnBadge status={r.status} />{r.refund?.simulated && <span className="badge sim">SIMULATED REFUND</span>}</div>
            {d.paymentMode === 'demo' && <OpsDemoBanner what="No refund is ever sent to a real payment provider in this build." />}
            <div className="notice info" role="status"><strong>{r.statusLabel}.</strong> {r.stageNote}</div>
            {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

            <div className="grid two">
              <section className="card">
                <h2>Case</h2>
                <table className="kv"><tbody>
                  <tr><td>Order</td><td><Link to={`/orders/${r.orderId}`}>{r.orderNumber}</Link></td></tr>
                  <tr><td>Reason</td><td>{r.reasonLabel}</td></tr>
                  <tr><td>Refund amount</td><td>{money(r.refundAmountAed)}</td></tr>
                  <tr><td>Put back in stock</td><td>{r.restock ? 'Yes, when completed' : 'No'}</td></tr>
                  <tr><td>Requested</td><td>{fmtDateTime(r.requestedAt)}</td></tr>
                  <tr><td>Decision</td><td>{r.decidedAt ? `${fmtDateTime(r.decidedAt)} by ${r.decidedByName ?? 'a user'}` : 'pending'}</td></tr>
                  <tr><td>Refund reference</td><td>{r.refund ? `${r.refund.reference}${r.refund.simulated ? ' (simulated)' : ''}` : 'none'}</td></tr>
                </tbody></table>
                {r.reasonText && <p className="muted">"{r.reasonText}"</p>}
                {r.decisionNote && <p className="muted small">Decision note: {r.decisionNote}</p>}
                <h3>Items</h3>
                <ul className="list">{d.items.map((i) => <li key={i.id}><span>{i.name}</span><span>{i.quantity} × {money(i.unitPriceAed)}</span></li>)}</ul>
                <label>Owner
                  <select aria-label="Owner" value={r.assignedTo ?? ''} disabled={!can('write')} onChange={(e) => assign(e.target.value)}>
                    <option value="">Unassigned</option>{(members.data?.members ?? []).map((m) => <option key={m.id} value={m.id}>{m.name} ({m.role})</option>)}
                  </select></label>
              </section>

              <section className="card actions-card">
                <h2>Decisions</h2>
                {!admin && <p className="muted">Only an admin or owner can approve, reject, refund or complete a return. You can still withdraw a request.</p>}
                {r.status === 'requested' && admin && (
                  <div className="form">
                    <label>Note (required to reject)<input aria-label="Decision note" value={note} onChange={(e) => setNote(e.target.value)} /></label>
                    <label className="inline-label"><input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} /> Put the goods back in stock when completed</label>
                    <div className="row wrap">
                      <button className="primary" disabled={busy} onClick={() => act('approve', { note: note || undefined, restock }, 'Return approved. No refund has been made yet.')}>Approve return</button>
                      <button disabled={busy || note.trim().length < 3} onClick={() => act('reject', { note }, 'Return rejected.')}>Reject</button>
                    </div>
                  </div>
                )}
                {r.status === 'approved' && admin && (
                  <div className="row wrap">
                    <button className="primary" disabled={busy} onClick={() => act('refund', undefined, 'Refund accepted by the DEMO payment provider (simulated). No real money moved.')}>Process refund (simulated)</button>
                    <div className="form"><label>Reject instead (note required)<input aria-label="Reject note" value={note} onChange={(e) => setNote(e.target.value)} /></label>
                      <button disabled={busy || note.trim().length < 3} onClick={() => act('reject', { note }, 'Return rejected.')}>Reject return</button></div>
                  </div>
                )}
                {r.status === 'refund_simulated' && admin && <button className="primary" disabled={busy} onClick={() => act('complete', {}, 'Return completed.')}>Complete return</button>}
                {(r.status === 'requested' || r.status === 'approved') && can('write') && <p><button disabled={busy} onClick={() => act('withdraw', undefined, 'Return withdrawn.')}>Withdraw request</button></p>}
                {['rejected', 'completed', 'withdrawn'].includes(r.status) && <p className="muted">This case is closed.</p>}
              </section>
            </div>

            <section className="card">
              <h2>History</h2>
              <ul className="list">{d.history.map((h) => <li key={h.id}><span>{EVENT_LABEL[h.event] ?? h.event}{h.note && <div className="muted small">{h.note}</div>}</span><span className="muted small">{h.actor} · {fmtDateTime(h.at)}</span></li>)}</ul>
            </section>
          </>
        );
      }}
    </Async>
  );
}
