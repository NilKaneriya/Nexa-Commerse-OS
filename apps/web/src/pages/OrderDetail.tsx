import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { EXCEPTION_KINDS, EXCEPTION_LABEL, ORDER_STATUS_LABEL, RETURN_REASONS, RETURN_REASON_LABEL } from '@nexa/shared';
import { api, ApiError, errMessage, fmtDateTime, money } from '../api';
import { useAuth, useWs } from '../auth';
import type { CustomerView, OrderDetailResponse, OrderStatus } from '../types';
import { Async, EVENT_LABEL, Empty, Notice, OpsDemoBanner, OrderStatusBadge, ReturnBadge, ComplaintBadge, SeverityDot, ShipmentBadge, useAsync } from '../ui';

const ACTION_LABEL: Partial<Record<OrderStatus, string>> = {
  confirmed: 'Confirm order (reserves stock)', processing: 'Start processing', ready_to_ship: 'Mark packed (ready to ship)', shipped: 'Ship (books the demo carrier)', delivered: 'Mark delivered', cancelled: 'Cancel order',
};

function ErrorBox({ error }: { error: unknown }) {
  const d = error instanceof ApiError ? (error.body as { details?: { available?: number; requested?: number } } | undefined)?.details : undefined;
  return <Notice kind="error">{errMessage(error)}{d?.available !== undefined && <> ({d.available} available, {d.requested} needed)</>}</Notice>;
}

function useAct(reload: () => void) {
  const ws = useWs();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'success'; text: string } | { kind: 'error'; error: unknown } | null>(null);
  async function act(method: 'POST' | 'PATCH', path: string, body?: unknown, ok?: string): Promise<boolean> {
    setBusy(true); setMsg(null);
    try { await api(`${ws}${path}`, { method, body }); if (ok) setMsg({ kind: 'success', text: ok }); reload(); return true; }
    catch (e) { setMsg({ kind: 'error', error: e }); reload(); return false; }
    finally { setBusy(false); }
  }
  const flash: ReactNode = msg ? (msg.kind === 'success' ? <Notice kind="success">{msg.text}</Notice> : <ErrorBox error={msg.error} />) : null;
  return { act, busy, flash };
}

export function OrderDetail() {
  const { id = '' } = useParams();
  const ws = useWs();
  const { can } = useAuth();
  const state = useAsync(() => api<OrderDetailResponse>(`${ws}/orders/${id}`), [ws, id]);
  const { act, busy, flash } = useAct(state.reload);
  const [reason, setReason] = useState('');
  const [showCustomer, setShowCustomer] = useState(false);

  return (
    <Async state={state}>
      {(d) => {
        const o = d.order;
        const canWrite = can('write');
        return (
          <>
            <p><Link to="/orders">← Orders</Link></p>
            <div className="row wrap"><h1>{o.orderNumber}</h1><OrderStatusBadge status={o.status} />{o.demoSource && <span className="badge mode-mock">DEMO STORE SAMPLE</span>}</div>
            <p className="muted">{o.customer.name} · {o.customer.phone}{o.customer.email ? ` · ${o.customer.email}` : ''} · placed {fmtDateTime(o.createdAt)}</p>
            {flash}

            {canWrite && o.allowedTransitions.length > 0 && (
              <section className="card actions-card" aria-label="Order actions">
                <h2>Next step</h2>
                <div className="row wrap">
                  {o.allowedTransitions.filter((t) => t !== 'cancelled').map((t) => (
                    <button key={t} className="primary" disabled={busy} onClick={() => act('POST', `/orders/${o.id}/transition`, { to: t }, `Order is now ${ORDER_STATUS_LABEL[t]}.`)}>{ACTION_LABEL[t] ?? ORDER_STATUS_LABEL[t]}</button>
                  ))}
                  {o.status === 'draft' && <Link className="button" to={`/orders/${o.id}/edit`}>Edit draft</Link>}
                </div>
                {o.allowedTransitions.includes('cancelled') && (
                  <form className="row wrap cancel-row" onSubmit={async (e: FormEvent) => { e.preventDefault(); if (await act('POST', `/orders/${o.id}/transition`, { to: 'cancelled', reason }, 'Order cancelled. Any reserved stock was released.')) setReason(''); }}>
                    <label className="grow">Cancel this order<input aria-label="Cancel reason" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (required)" /></label>
                    <button disabled={busy || reason.trim().length < 3}>Cancel order</button>
                  </form>
                )}
              </section>
            )}

            <div className="grid two">
              <div className="stack">
                <section className="card">
                  <h2>Items</h2>
                  <div className="table-wrap"><table>
                    <thead><tr><th>Product</th><th>Unit price</th><th>Qty</th><th>Line total</th></tr></thead>
                    <tbody>{d.items.map((i) => (
                      <tr key={i.id}><td><Link to={`/products/${i.productId}`}>{i.name}</Link><div className="muted small">{i.sku}{i.description ? ` · ${i.description.slice(0, 70)}` : ''}</div></td><td>{money(i.unitPriceAed)}</td><td>{i.quantity}</td><td>{money(i.lineTotalAed)}</td></tr>
                    ))}</tbody>
                  </table></div>
                  <table className="kv"><tbody>
                    <tr><td>Subtotal</td><td>{money(o.subtotalAed)}</td></tr>
                    <tr><td>Discount</td><td>- {money(o.discountAed)}</td></tr>
                    <tr><td>Delivery</td><td>{money(o.deliveryChargeAed)}</td></tr>
                    <tr className="sum"><td>Total</td><td>{money(o.totalAed)}</td></tr>
                  </tbody></table>
                  <p className="muted small">{d.snapshotNote}</p>
                </section>
                <Delivery d={d} />
                <Payment d={d} act={act} busy={busy} canWrite={canWrite} />
              </div>
              <div className="stack">
                <Shipment d={d} act={act} busy={busy} canWrite={canWrite} />
                <Returns d={d} act={act} busy={busy} canWrite={canWrite} />
                <Complaints d={d} act={act} busy={busy} canWrite={canWrite} />
              </div>
            </div>

            <section className="card">
              <div className="row between"><h2>Customer view</h2><button onClick={() => setShowCustomer((s) => !s)}>{showCustomer ? 'Hide' : 'Preview what the customer sees'}</button></div>
              {showCustomer && <CustomerPreview orderId={o.id} />}
              {!showCustomer && <p className="muted small">The customer-facing summary never includes internal notes, supplier costs or margins.</p>}
            </section>

            <section className="card">
              <h2>History</h2>
              <ul className="list">{d.history.map((h) => (
                <li key={h.id}><span>{EVENT_LABEL[h.event] ?? h.event}{h.to ? <> → <strong>{ORDER_STATUS_LABEL[h.to as OrderStatus] ?? h.to}</strong></> : null}{h.note && <div className="muted small">{h.note}</div>}</span><span className="muted small">{h.actor} · {fmtDateTime(h.at)}</span></li>
              ))}</ul>
            </section>
          </>
        );
      }}
    </Async>
  );
}

function Delivery({ d }: { d: OrderDetailResponse }) {
  const o = d.order;
  return (
    <section className="card">
      <h2>Delivery</h2>
      <p>{o.customer.name}<br />{o.delivery.address}, {o.delivery.emirate}</p>
      {o.notes && <p className="muted small">Internal note: {o.notes}</p>}
      {o.cancelReason && <p className="neg">Cancelled: {o.cancelReason}</p>}
    </section>
  );
}

type ActFn = (method: 'POST' | 'PATCH', path: string, body?: unknown, ok?: string) => Promise<boolean>;
interface PanelProps { d: OrderDetailResponse; act: ActFn; busy: boolean; canWrite: boolean }

function Payment({ d, act, busy, canWrite }: PanelProps) {
  const o = d.order;
  const recorded = o.payment.status === 'paid' || o.payment.status === 'unpaid';
  return (
    <section className="card">
      <h2>Payment</h2>
      <p>{o.payment.method === 'cod' ? 'Cash on delivery' : o.payment.method.replace('_', ' ')} · <strong>{o.payment.status.replace('_', ' ')}</strong></p>
      <p className="muted small">Payment is recorded by a person. No payment service is contacted.{o.payment.note ? ` Note: ${o.payment.note}` : ''}</p>
      {canWrite && recorded && o.status !== 'cancelled' && (
        <button disabled={busy} onClick={() => act('POST', `/orders/${o.id}/payment`, { status: o.payment.status === 'paid' ? 'unpaid' : 'paid', note: 'Recorded in the dashboard' }, 'Payment status recorded.')}>
          {o.payment.status === 'paid' ? 'Mark as unpaid' : 'Mark as paid'}
        </button>
      )}
    </section>
  );
}

function Shipment({ d, act, busy, canWrite }: PanelProps) {
  const sh = d.shipment;
  const [kind, setKind] = useState<string>(EXCEPTION_KINDS[0]);
  const [note, setNote] = useState('');
  const [resolveNote, setResolveNote] = useState('');
  if (!sh) return <section className="card"><h2>Shipment</h2><Empty>No shipment yet. One is created when the order is marked packed.</Empty></section>;
  const base = `/orders/${d.order.id}/shipment`;
  return (
    <section className="card">
      <div className="row between wrap"><h2>Shipment</h2><span><ShipmentBadge status={sh.status} /> {sh.simulated && <span className="badge sim" title="Booked with the demo carrier. No real parcel exists.">SIMULATED</span>}</span></div>
      <table className="kv"><tbody>
        <tr><td>Carrier</td><td>{sh.carrier}{sh.simulated ? ' (demo)' : ''}</td></tr>
        <tr><td>Tracking number</td><td>{sh.trackingNumber ?? 'not booked yet'}</td></tr>
        <tr><td>Packed</td><td>{fmtDateTime(sh.packedAt) || '–'}</td></tr>
        <tr><td>Shipped</td><td>{fmtDateTime(sh.shippedAt) || '–'}</td></tr>
        <tr><td>Expected delivery</td><td>{sh.expectedDeliveryDate ?? '–'}</td></tr>
        <tr><td>Delivered</td><td>{fmtDateTime(sh.deliveredAt) || '–'}</td></tr>
      </tbody></table>
      {sh.simulated && sh.trackingNumber && <p className="muted small">This is a demo booking. Real shipments need a carrier account (see Operations → Integrations).</p>}
      {sh.exception && <Notice kind="error">Delivery exception: {EXCEPTION_LABEL[sh.exception.kind as keyof typeof EXCEPTION_LABEL] ?? sh.exception.kind}. {sh.exception.note}</Notice>}
      {canWrite && sh.simulated && (sh.status === 'in_transit' || sh.status === 'out_for_delivery') && (
        <div className="row wrap"><span className="muted small">Demo carrier events:</span>
          {sh.status === 'in_transit' && <button disabled={busy} onClick={() => act('POST', `${base}/simulate`, { event: 'out_for_delivery' }, 'Simulated: out for delivery.')}>Simulate: out for delivery</button>}
          <button disabled={busy} onClick={() => act('POST', `${base}/simulate`, { event: 'delivered' }, 'Simulated: delivered.')}>Simulate: delivered</button>
        </div>
      )}
      {canWrite && (sh.status === 'in_transit' || sh.status === 'out_for_delivery') && (
        <form className="form" onSubmit={async (e) => { e.preventDefault(); if (await act('POST', `${base}/exception`, { kind, note }, 'Delivery exception recorded.')) setNote(''); }}>
          <h3>Record a delivery exception</h3>
          <label>Kind<select value={kind} onChange={(e) => setKind(e.target.value)}>{EXCEPTION_KINDS.map((k) => <option key={k} value={k}>{EXCEPTION_LABEL[k]}</option>)}</select></label>
          <label>What happened<input required minLength={3} value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <button disabled={busy || note.trim().length < 3}>Record exception</button>
        </form>
      )}
      {canWrite && sh.status === 'exception' && (
        <form className="form" onSubmit={async (e) => { e.preventDefault(); if (await act('POST', `${base}/exception/resolve`, { note: resolveNote }, 'Exception resolved. The shipment is back in transit.')) setResolveNote(''); }}>
          <h3>Resolve the exception</h3>
          <label>How was it resolved<input required minLength={3} value={resolveNote} onChange={(e) => setResolveNote(e.target.value)} /></label>
          <button className="primary" disabled={busy || resolveNote.trim().length < 3}>Resolve exception</button>
        </form>
      )}
    </section>
  );
}

function Returns({ d, act, busy, canWrite }: PanelProps) {
  const [itemId, setItemId] = useState('');
  const [qty, setQty] = useState(1);
  const [reason, setReason] = useState<string>(RETURN_REASONS[0]);
  const [text, setText] = useState('');
  const chosen = d.items.find((i) => i.id === (itemId || d.items[0]?.id));
  return (
    <section className="card">
      <h2>Returns and refunds</h2>
      {d.returns.length === 0 ? <p className="muted">No returns for this order.</p> : (
        <ul className="list">{d.returns.map((r) => (
          <li key={r.id}><span><Link to={`/returns/${r.id}`}>{RETURN_REASON_LABEL[r.reasonCode as keyof typeof RETURN_REASON_LABEL] ?? r.reasonCode}</Link> <ReturnBadge status={r.status} /></span><span>{money(r.refundAmountAed)}</span></li>
        ))}</ul>
      )}
      {canWrite && d.order.status === 'delivered' && chosen && (
        <form className="form" onSubmit={async (e) => { e.preventDefault(); if (await act('POST', `/orders/${d.order.id}/returns`, { reasonCode: reason, reasonText: text.trim() || null, items: [{ orderItemId: chosen.id, quantity: qty }] }, 'Return requested. An admin must approve it. No refund has been made.')) setText(''); }}>
          <h3>Request a return</h3>
          <label>Item<select value={chosen.id} onChange={(e) => { setItemId(e.target.value); setQty(1); }}>{d.items.map((i) => <option key={i.id} value={i.id}>{i.name} (bought {i.quantity})</option>)}</select></label>
          <label>Quantity<input type="number" min={1} max={chosen.quantity} value={qty} onChange={(e) => setQty(Number(e.target.value))} /></label>
          <label>Reason<select value={reason} onChange={(e) => setReason(e.target.value)}>{RETURN_REASONS.map((r) => <option key={r} value={r}>{RETURN_REASON_LABEL[r]}</option>)}</select></label>
          <label>Details (optional)<input value={text} onChange={(e) => setText(e.target.value)} /></label>
          <button disabled={busy}>Request return</button>
        </form>
      )}
    </section>
  );
}

function Complaints({ d, act, busy, canWrite }: PanelProps) {
  const [subject, setSubject] = useState('');
  const [desc, setDesc] = useState('');
  const [severity, setSeverity] = useState('medium');
  return (
    <section className="card">
      <h2>Complaints</h2>
      {d.complaints.length === 0 ? <p className="muted">No complaints linked to this order.</p> : (
        <ul className="list">{d.complaints.map((c) => <li key={c.id}><span><Link to={`/complaints/${c.id}`}>{c.subject}</Link> <SeverityDot severity={c.severity} /></span><ComplaintBadge status={c.status} /></li>)}</ul>
      )}
      {canWrite && (
        <form className="form" onSubmit={async (e) => { e.preventDefault(); if (await act('POST', '/complaints', { subject, description: desc, severity, orderId: d.order.id }, 'Complaint logged.')) { setSubject(''); setDesc(''); } }}>
          <h3>Log a complaint</h3>
          <label>Subject<input required minLength={3} value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
          <label>What the customer said<input required minLength={3} value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
          <label>Severity<select value={severity} onChange={(e) => setSeverity(e.target.value)}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
          <button disabled={busy || subject.trim().length < 3 || desc.trim().length < 3}>Log complaint</button>
        </form>
      )}
    </section>
  );
}

function CustomerPreview({ orderId }: { orderId: string }) {
  const ws = useWs();
  const state = useAsync(() => api<CustomerView>(`${ws}/orders/${orderId}/customer-view`), [ws, orderId]);
  return (
    <Async state={state}>
      {(v) => (
        <div className="ad-preview" data-testid="customer-view">
          <div className="headline">Order {v.orderNumber}: {v.status}</div>
          <ul>{v.items.map((i, k) => <li key={k}>{i.quantity} × {i.name} – {money(i.lineTotalAed)}</li>)}</ul>
          <p>Total {money(v.totalAed)} ({v.paymentMethod === 'cod' ? 'cash on delivery' : v.paymentMethod}, {v.paymentStatus.replace('_', ' ')})</p>
          <p>Delivering to {v.delivery.name}, {v.delivery.address}, {v.delivery.emirate}</p>
          {v.tracking && <p>Tracking: {v.tracking.carrier} {v.tracking.trackingNumber} ({v.tracking.status.replace('_', ' ')}){v.tracking.simulated ? ' – demo tracking' : ''}</p>}
        </div>
      )}
    </Async>
  );
}
