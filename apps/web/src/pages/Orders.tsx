import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { EMIRATES, ORDER_STATUSES, ORDER_STATUS_LABEL, PAYMENT_STATUSES } from '@nexa/shared';
import { api, errMessage, fmtDateTime, money } from '../api';
import { useAuth, useWs } from '../auth';
import type { Order } from '../types';
import { Async, Empty, Notice, OpsDemoBanner, OrderStatusBadge, useAsync } from '../ui';

export function Orders() {
  const ws = useWs();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const [q, setQ] = useState('');
  const [payment, setPayment] = useState('');
  const [emirate, setEmirate] = useState('');
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const qs = new URLSearchParams();
  if (status) qs.set('status', status);
  if (q.trim()) qs.set('q', q.trim());
  if (payment) qs.set('paymentStatus', payment);
  if (emirate) qs.set('emirate', emirate);
  const state = useAsync(() => api<{ total: number; orders: Order[] }>(`${ws}/orders?${qs}`), [ws, qs.toString()]);

  async function importDemo() {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ imported: number; skipped: number; errors: { reason: string }[] }>(`${ws}/orders/import-demo`, { method: 'POST' });
      setMsg({ kind: r.errors.length ? 'error' : 'success', text: `${r.imported} sample order(s) imported as drafts, ${r.skipped} already imported${r.errors.length ? `, ${r.errors.length} failed: ${r.errors.map((e) => e.reason).join('; ')}` : ''}.` });
      state.reload();
    } catch (e) { setMsg({ kind: 'error', text: errMessage(e) }); } finally { setBusy(false); }
  }

  return (
    <>
      <div className="page-header">
        <div><h1>Orders</h1><p className="page-desc">Every order with its status, payment and delivery. Open one to move it forward, ship it or handle a return.</p></div>
        {can('write') && (
          <div className="row wrap">
            <button onClick={importDemo} disabled={busy}>Import demo store orders</button>
            <Link className="button primary-link" to="/orders/new">New order</Link>
          </div>
        )}
      </div>
      <OpsDemoBanner what="Orders are entered by hand. The online store connection is a demo: the import button adds two SAMPLE orders, not real store data." />
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <div className="filters row wrap">
        <label className="inline-label">Status
          <select aria-label="Status filter" value={status} onChange={(e) => { const p = new URLSearchParams(params); if (e.target.value) p.set('status', e.target.value); else p.delete('status'); setParams(p); }}>
            <option value="">All</option>{ORDER_STATUSES.map((s) => <option key={s} value={s}>{ORDER_STATUS_LABEL[s]}</option>)}
          </select></label>
        <label className="inline-label">Payment
          <select aria-label="Payment filter" value={payment} onChange={(e) => setPayment(e.target.value)}><option value="">All</option>{PAYMENT_STATUSES.map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}</select></label>
        <label className="inline-label">Emirate
          <select aria-label="Emirate filter" value={emirate} onChange={(e) => setEmirate(e.target.value)}><option value="">All</option>{EMIRATES.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        <label className="inline-label">Search<input type="search" value={q} placeholder="Order number, name or phone" onChange={(e) => setQ(e.target.value)} /></label>
      </div>
      <Async state={state}>
        {({ orders, total }) => orders.length === 0 ? (
          <Empty>{status || q || payment || emirate ? 'No orders match these filters.' : 'No orders yet. Use "New order" to record the first one.'}</Empty>
        ) : (
          <>
            <p className="muted small">{total} order(s){orders.length < total ? `, showing the latest ${orders.length}` : ''}</p>
            <div className="table-wrap"><table>
              <thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Items</th><th>Total</th><th>Payment</th><th>Placed</th></tr></thead>
              <tbody>{orders.map((o) => (
                <tr key={o.id}>
                  <td><Link to={`/orders/${o.id}`}>{o.orderNumber}</Link>{o.demoSource && <div className="muted small">demo store sample</div>}</td>
                  <td>{o.customer.name}<div className="muted small">{o.delivery.emirate}</div></td>
                  <td><OrderStatusBadge status={o.status} /></td>
                  <td>{o.units} unit(s)<div className="muted small">{o.itemCount} line(s)</div></td>
                  <td>{money(o.totalAed)}</td>
                  <td>{o.payment.status.replace('_', ' ')}<div className="muted small">{o.payment.method}</div></td>
                  <td className="small">{fmtDateTime(o.createdAt)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          </>
        )}
      </Async>
    </>
  );
}
