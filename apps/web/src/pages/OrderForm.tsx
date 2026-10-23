import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { EMIRATES, OrderCalcError, PAYMENT_METHODS, computeOrderTotals } from '@nexa/shared';
import { api, errMessage, money } from '../api';
import { useWs } from '../auth';
import type { InventoryRow, OrderDetailResponse, ProductRow } from '../types';
import { Async, Notice, useAsync } from '../ui';

interface Line { productId: string; quantity: number }

/** New order, or edit of a draft (route /orders/:id/edit). The server recomputes everything: this page only previews. */
export function OrderForm() {
  const ws = useWs();
  const nav = useNavigate();
  const { id } = useParams();
  const editing = !!id;
  const products = useAsync(() => api<{ products: ProductRow[] }>(`${ws}/products`), [ws]);
  const stock = useAsync(() => api<{ items: InventoryRow[] }>(`${ws}/inventory`), [ws]);
  const existing = useAsync(() => (id ? api<OrderDetailResponse>(`${ws}/orders/${id}`) : Promise.resolve(null)), [ws, id]);

  const [f, setF] = useState({ customerName: '', customerPhone: '', customerEmail: '', deliveryAddress: '', deliveryEmirate: 'Dubai', paymentMethod: 'cod', notes: '', discount: '0', delivery: '15' });
  const [lines, setLines] = useState<Line[]>([{ productId: '', quantity: 1 }]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const d = existing.data;
    if (!d) return;
    setF({ customerName: d.order.customer.name, customerPhone: d.order.customer.phone, customerEmail: d.order.customer.email ?? '', deliveryAddress: d.order.delivery.address, deliveryEmirate: d.order.delivery.emirate,
      paymentMethod: d.order.payment.method, notes: d.order.notes ?? '', discount: String(d.order.discountAed), delivery: String(d.order.deliveryChargeAed) });
    setLines(d.items.map((i) => ({ productId: i.productId, quantity: i.quantity })));
  }, [existing.data]);

  const catalogue = useMemo(() => new Map((products.data?.products ?? []).filter((p) => !p.archivedAt && p.status !== 'rejected').map((p) => [p.id, p])), [products.data]);
  const available = useMemo(() => new Map((stock.data?.items ?? []).map((i) => [i.productId, i])), [stock.data]);

  const preview = useMemo(() => {
    const chosen = lines.filter((l) => l.productId && catalogue.has(l.productId));
    if (chosen.length === 0) return { error: 'Add at least one product.' as string | null, totals: null };
    try {
      return { error: null, totals: computeOrderTotals(chosen.map((l) => ({ unitPriceAed: catalogue.get(l.productId)!.sellingPriceAed, quantity: l.quantity })), Number(f.discount) || 0, Number(f.delivery) || 0) };
    } catch (e) { return { error: e instanceof OrderCalcError ? e.message : 'Check the quantities and amounts.', totals: null }; }
  }, [lines, catalogue, f.discount, f.delivery]);

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    const body = {
      customerName: f.customerName, customerPhone: f.customerPhone, customerEmail: f.customerEmail.trim() || null, deliveryAddress: f.deliveryAddress, deliveryEmirate: f.deliveryEmirate,
      paymentMethod: f.paymentMethod, notes: f.notes.trim() || null, discountAed: Number(f.discount) || 0, deliveryChargeAed: Number(f.delivery) || 0,
      items: lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, quantity: l.quantity })),
    };
    try {
      const out = editing
        ? await api<OrderDetailResponse>(`${ws}/orders/${id}`, { method: 'PATCH', body })
        : await api<OrderDetailResponse>(`${ws}/orders`, { method: 'POST', body, headers: { 'idempotency-key': crypto.randomUUID() } });
      nav(`/orders/${out.order.id}`);
    } catch (e2) { setErr(errMessage(e2)); setBusy(false); }
  }

  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const formBody = (
    <form className="grid two" onSubmit={submit}>
              <section className="card">
                <h2>Customer and delivery</h2>
                <div className="form">
                  <label>Customer name<input required value={f.customerName} onChange={set('customerName')} /></label>
                  <label>Phone<input required value={f.customerPhone} onChange={set('customerPhone')} placeholder="050 123 4567" /></label>
                  <label>Email (optional)<input type="email" value={f.customerEmail} onChange={set('customerEmail')} /></label>
                  <label>Delivery address<input required minLength={5} value={f.deliveryAddress} onChange={set('deliveryAddress')} /></label>
                  <label>Emirate<select value={f.deliveryEmirate} onChange={set('deliveryEmirate')}>{EMIRATES.map((x) => <option key={x}>{x}</option>)}</select></label>
                  <label>Payment method<select value={f.paymentMethod} onChange={set('paymentMethod')}>{PAYMENT_METHODS.map((x) => <option key={x} value={x}>{x === 'cod' ? 'Cash on delivery' : x.replace('_', ' ')}</option>)}</select></label>
                  <label>Internal notes (never shown to the customer)<input value={f.notes} onChange={set('notes')} /></label>
                </div>
              </section>
              <section className="card">
                <h2>Items</h2>
                <Async state={products}>
                  {() => (
                    <>
                      {lines.map((l, i) => {
                        const p = l.productId ? catalogue.get(l.productId) : undefined;
                        const s = l.productId ? available.get(l.productId) : undefined;
                        return (
                          <div key={i} className="row wrap line-row">
                            <label className="grow">Product
                              <select required aria-label={`Product ${i + 1}`} value={l.productId} onChange={(e) => setLine(i, { productId: e.target.value })}>
                                <option value="">Choose a product</option>
                                {[...catalogue.values()].map((c) => <option key={c.id} value={c.id} disabled={lines.some((x, j) => j !== i && x.productId === c.id)}>{c.name} ({c.sku}) {money(c.sellingPriceAed)}</option>)}
                              </select></label>
                            <label>Qty<input aria-label={`Quantity ${i + 1}`} type="number" min={1} max={1000} value={l.quantity} onChange={(e) => setLine(i, { quantity: Number(e.target.value) })} /></label>
                            <button type="button" onClick={() => setLines((ls) => ls.length > 1 ? ls.filter((_, j) => j !== i) : ls)} aria-label={`Remove line ${i + 1}`}>Remove</button>
                            {p && <p className="muted small full">{money(p.sellingPriceAed)} each · {s ? (s.available <= 0 ? <span className="neg">no stock available</span> : `${s.available} available`) : <span className="neg">stock not recorded</span>}</p>}
                          </div>
                        );
                      })}
                      <button type="button" onClick={() => setLines((ls) => [...ls, { productId: '', quantity: 1 }])}>Add another product</button>
                    </>
                  )}
                </Async>
                <div className="form inline">
                  <label>Discount (AED)<input type="number" min={0} step="0.01" value={f.discount} onChange={set('discount')} /></label>
                  <label>Delivery charge (AED)<input type="number" min={0} step="0.01" value={f.delivery} onChange={set('delivery')} /></label>
                </div>
                <h3>Total (preview)</h3>
                {preview.totals ? (
                  <table className="kv"><tbody>
                    <tr><td>Subtotal</td><td>{money(preview.totals.subtotalAed)}</td></tr>
                    <tr><td>Discount</td><td>- {money(preview.totals.discountAed)}</td></tr>
                    <tr><td>Delivery</td><td>{money(preview.totals.deliveryChargeAed)}</td></tr>
                    <tr className="sum"><td>Total</td><td>{money(preview.totals.totalAed)}</td></tr>
                    <tr><td className="muted small">VAT included (5%)</td><td className="muted small">{money(preview.totals.vatIncludedAed)}</td></tr>
                  </tbody></table>
                ) : <p className="muted">{preview.error}</p>}
                <p className="muted small">Prices come from the catalogue when you save. The server calculates the final totals; this preview is only a guide.</p>
                {err && <Notice kind="error">{err}</Notice>}
                <button className="primary" type="submit" disabled={busy || !preview.totals}>{busy ? 'Saving…' : editing ? 'Save draft' : 'Create draft order'}</button>
              </section>
    </form>
  );

  return (
    <>
      <p><Link to={editing ? `/orders/${id}` : '/orders'}>← {editing ? 'Order' : 'Orders'}</Link></p>
      <h1>{editing ? 'Edit draft order' : 'New order'}</h1>
      {editing ? (
        <Async state={existing}>
          {(d) => d && d.order.status !== 'draft'
            ? <Notice kind="error">Only a draft order can be edited. This order is {d.order.statusLabel}.</Notice>
            : formBody}
        </Async>
      ) : formBody}
    </>
  );
}
