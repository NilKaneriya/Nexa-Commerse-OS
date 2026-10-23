import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { COMPLAINT_CATEGORIES, COMPLAINT_STATUSES, RETURN_STATUSES, RETURN_STATUS_LABEL } from '@nexa/shared';
import { api, errMessage, fmtDateTime, money } from '../api';
import { useAuth, useWs } from '../auth';
import type { Complaint, Order, ReturnCase } from '../types';
import { Async, ComplaintBadge, Empty, Notice, OpsDemoBanner, ReturnBadge, SeverityDot, useAsync } from '../ui';

export function Returns() {
  const ws = useWs();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'complaints' ? 'complaints' : 'returns';
  const go = (t: string) => { const p = new URLSearchParams(); if (t === 'complaints') p.set('tab', 'complaints'); setParams(p); };
  return (
    <>
      <div className="page-header"><div><h1>Returns and complaints</h1><p className="page-desc">Return and refund cases, and customer complaints, with who owns each and what happened.</p></div></div>
      <div className="row tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'returns'} className={tab === 'returns' ? 'primary' : ''} onClick={() => go('returns')}>Returns and refunds</button>
        <button role="tab" aria-selected={tab === 'complaints'} className={tab === 'complaints' ? 'primary' : ''} onClick={() => go('complaints')}>Complaints</button>
      </div>
      {tab === 'returns' ? <ReturnsList /> : <ComplaintsList canWrite={can('write')} />}
    </>
  );
}

function ReturnsList() {
  const ws = useWs();
  const [status, setStatus] = useState('');
  const state = useAsync(() => api<{ returns: ReturnCase[] }>(`${ws}/returns${status ? `?status=${status}` : ''}`), [ws, status]);
  return (
    <>
      <OpsDemoBanner what="Refunds are never sent to a payment provider. An approved refund is accepted by a demo provider and labelled 'Refund simulated': no real money moves." />
      <div className="filters row wrap">
        <label className="inline-label">Status
          <select aria-label="Return status filter" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{RETURN_STATUSES.map((s) => <option key={s} value={s}>{RETURN_STATUS_LABEL[s]}</option>)}</select></label>
      </div>
      <p className="muted small">Requests are made from an order that has been delivered.</p>
      <Async state={state}>
        {({ returns }) => returns.length === 0 ? <Empty>No returns{status ? ' with this status' : ' yet'}.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Order</th><th>Reason</th><th>Status</th><th>Refund</th><th>Owner</th><th>Requested</th></tr></thead>
            <tbody>{returns.map((r) => (
              <tr key={r.id}>
                <td><Link to={`/returns/${r.id}`}>{r.orderNumber}</Link></td>
                <td>{r.reasonLabel}</td>
                <td><ReturnBadge status={r.status} /></td>
                <td>{money(r.refundAmountAed)}{r.refund?.simulated && <div><span className="badge sim">SIMULATED</span></div>}</td>
                <td>{r.assigneeName ?? <span className="muted">unassigned</span>}</td>
                <td className="small">{fmtDateTime(r.requestedAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Async>
    </>
  );
}

function ComplaintsList({ canWrite }: { canWrite: boolean }) {
  const ws = useWs();
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(false);
  const state = useAsync(() => api<{ complaints: Complaint[] }>(`${ws}/complaints${status ? `?status=${status}` : ''}`), [ws, status]);
  const orders = useAsync(() => api<{ orders: Order[] }>(`${ws}/orders?limit=200`), [ws]);
  const [f, setF] = useState({ subject: '', description: '', category: 'other', severity: 'medium', orderId: '' });
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      await api(`${ws}/complaints`, { method: 'POST', body: { ...f, orderId: f.orderId || null } });
      setMsg({ kind: 'success', text: 'Complaint logged.' }); setF({ subject: '', description: '', category: 'other', severity: 'medium', orderId: '' }); setOpen(false); state.reload();
    } catch (e2) { setMsg({ kind: 'error', text: errMessage(e2) }); }
  }
  return (
    <>
      <div className="row between wrap">
        <div className="filters row wrap"><label className="inline-label">Status
          <select aria-label="Complaint status filter" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{COMPLAINT_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}</select></label></div>
        {canWrite && <button onClick={() => setOpen((o) => !o)}>{open ? 'Cancel' : 'Log a complaint'}</button>}
      </div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {open && (
        <form className="card form" onSubmit={create}>
          <label>Subject<input required minLength={3} value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></label>
          <label>Description<input required minLength={3} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          <label>Category<select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{COMPLAINT_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></label>
          <label>Severity<select value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
          <label>Order (optional)<select value={f.orderId} onChange={(e) => setF({ ...f, orderId: e.target.value })}><option value="">No order</option>{(orders.data?.orders ?? []).map((o) => <option key={o.id} value={o.id}>{o.orderNumber} – {o.customer.name}</option>)}</select></label>
          <button className="primary" disabled={f.subject.trim().length < 3 || f.description.trim().length < 3}>Save complaint</button>
        </form>
      )}
      <Async state={state}>
        {({ complaints }) => complaints.length === 0 ? <Empty>No complaints{status ? ' with this status' : ' yet'}.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Complaint</th><th>Severity</th><th>Status</th><th>Order</th><th>Owner</th><th>Opened</th></tr></thead>
            <tbody>{complaints.map((c) => (
              <tr key={c.id}>
                <td><Link to={`/complaints/${c.id}`}>{c.subject}</Link><div className="muted small">{c.category}</div></td>
                <td><SeverityDot severity={c.severity} /></td>
                <td><ComplaintBadge status={c.status} /></td>
                <td>{c.orderId ? <Link to={`/orders/${c.orderId}`}>{c.orderNumber}</Link> : <span className="muted">none</span>}</td>
                <td>{c.assigneeName ?? <span className="muted">unassigned</span>}</td>
                <td className="small">{fmtDateTime(c.createdAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Async>
    </>
  );
}
