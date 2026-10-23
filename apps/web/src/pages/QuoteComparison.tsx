import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, errMessage, fmtDateTime, money } from '../api';
import { useAuth, useWs } from '../auth';
import { Dialog } from '../components/Dialog';
import { EmptyState, useBusy, useToast } from '../components/Feedback';
import { Icon } from '../components/Icon';
import { PageHeader, SourceTag, StatusPill } from '../components/Primitives';
import { SortTh, useSort } from '../components/useSort';
import type { ProductRow, QuoteComparisonRow, Supplier } from '../types';
import { Async, Notice, useAsync } from '../ui';

const BASIS_KIND = { verified: 'verified', estimate: 'estimate', assumption: 'assumption' } as const;
const ACCESSORS = {
  product: (r: QuoteComparisonRow) => r.productName, supplier: (r: QuoteComparisonRow) => r.supplierName, landed: (r: QuoteComparisonRow) => r.landedCostAed,
  margin: (r: QuoteComparisonRow) => r.marginPct, cpa: (r: QuoteComparisonRow) => r.breakEvenCpaAed, lead: (r: QuoteComparisonRow) => r.leadTimeDays, quoted: (r: QuoteComparisonRow) => r.quotedAt,
};

/** All quotations side by side, with what each figure is based on. Cost is verified only when a person marked the quotation verified. */
export function QuoteComparison() {
  const ws = useWs();
  const { can } = useAuth();
  const [productId, setProductId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [open, setOpen] = useState(false);
  const qs = new URLSearchParams();
  if (productId) qs.set('productId', productId);
  if (supplierId) qs.set('supplierId', supplierId);
  const state = useAsync(() => api<{ quotes: QuoteComparisonRow[] }>(`${ws}/quotes?${qs}`), [ws, productId, supplierId]);
  const products = useAsync(() => api<{ products: ProductRow[] }>(`${ws}/products`), [ws]);
  const suppliers = useAsync(() => api<{ suppliers: Supplier[] }>(`${ws}/suppliers`), [ws]);
  const rows = state.data?.quotes ?? [];
  const { sorted, sort, toggle } = useSort(rows, ACCESSORS, { key: 'landed', dir: 'asc' });
  const cheapest = useMemo(() => {
    const m = new Map<string, number>();
    // A quote without shipping is incomplete, so it can never be called the lowest.
    for (const r of rows) if (r.shippingEntered) m.set(r.productId, Math.min(m.get(r.productId) ?? Infinity, r.landedCostAed));
    return m;
  }, [rows]);

  return (
    <>
      <PageHeader
        title="Quote comparison"
        description="Compare supplier quotations by landed cost, margin and break-even CPA. Listing prices, estimates and verified quotations are labelled differently."
        actions={<>
          <Link className="button" to="/suppliers">Suppliers</Link>
          {can('write') && <button className="primary" onClick={() => setOpen(true)}><Icon name="plus" className="icon-sm" /> Record a quotation</button>}
        </>}
      />
      <div className="toolbar">
        <label>Product<select aria-label="Filter by product" value={productId} onChange={(e) => setProductId(e.target.value)}><option value="">All products</option>{(products.data?.products ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>Supplier<select aria-label="Filter by supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}><option value="">All suppliers</option>{(suppliers.data?.suppliers ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <span className="muted small">{rows.length} quotation(s)</span>
      </div>
      <Async state={state}>
        {() => rows.length === 0 ? (
          <div className="card"><EmptyState icon="supplier" title="No quotations yet" action={can('write') ? <button className="primary" onClick={() => setOpen(true)}>Record a quotation</button> : undefined}>
            Record a supplier quotation (or import a CSV) to see landed cost, margin and break-even CPA here.
          </EmptyState></div>
        ) : (
          <div className="table-wrap"><table>
            <thead><tr>
              <SortTh label="Product" k="product" sort={sort} toggle={toggle} /><SortTh label="Supplier" k="supplier" sort={sort} toggle={toggle} /><th>Basis</th><th>Unit cost</th><th>MOQ</th><th>Shipping</th>
              <SortTh label="Landed cost" k="landed" sort={sort} toggle={toggle} /><SortTh label="Margin" k="margin" sort={sort} toggle={toggle} /><SortTh label="Break-even CPA" k="cpa" sort={sort} toggle={toggle} />
              <SortTh label="Lead time" k="lead" sort={sort} toggle={toggle} /><SortTh label="Quoted" k="quoted" sort={sort} toggle={toggle} /><th>Verification</th>
            </tr></thead>
            <tbody>{sorted.map((r) => (
              <tr key={r.id}>
                <td><Link to={`/products/${r.productId}`}>{r.productName}</Link><div className="muted small">{r.productSku} · sells at {money(r.productPriceAed)}</div></td>
                <td>{r.supplierName}{r.notes && <div className="muted small" title={r.notes}>{r.notes.slice(0, 48)}{r.notes.length > 48 ? '…' : ''}</div>}</td>
                <td><SourceTag kind={BASIS_KIND[r.quality]} label={r.basis} /></td>
                <td>{r.unitPrice.toFixed(2)} {r.currency}{r.currency !== 'AED' && <div className="muted small">rate {r.fxToAed}</div>}</td>
                <td>{r.moq}</td>
                <td>{r.shippingEntered ? <>{money(r.intlShippingPerUnitAed)} <SourceTag kind="estimate" label="Estimated" /></> : <StatusPill tone="warn">Not entered</StatusPill>}</td>
                <td><strong>{money(r.landedCostAed)}</strong>{r.shippingEntered && cheapest.get(r.productId) === r.landedCostAed && rows.filter((x) => x.productId === r.productId && x.shippingEntered).length > 1 && <div><StatusPill tone="ok">Lowest for this product</StatusPill></div>}</td>
                <td className={r.marginPct < 0 ? 'neg' : ''}>{(r.marginPct * 100).toFixed(1)}%<div className="muted small">{money(r.marginAed)} / unit</div></td>
                <td>{money(r.breakEvenCpaAed)}</td>
                <td>{r.leadTimeDays === null ? <span className="muted">unknown</span> : `${r.leadTimeDays} days`}</td>
                <td className="small">{fmtDateTime(r.quotedAt)}</td>
                <td>{r.verification === 'verified' ? <SourceTag kind="verified" /> : <SourceTag kind="unverified" />}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Async>
      <p className="muted small">Landed cost = supplier price converted to AED + international shipping + duty + clearance. When shipping has not been entered the figure is incomplete and profitability is not fully validated. A supplier is only verified when a person marks the quotation verified.</p>
      <RecordQuote open={open} onClose={() => setOpen(false)} products={products.data?.products ?? []} suppliers={suppliers.data?.suppliers ?? []} onSaved={() => { setOpen(false); state.reload(); }} />
    </>
  );
}

function RecordQuote({ open, onClose, products, suppliers, onSaved }: { open: boolean; onClose: () => void; products: ProductRow[]; suppliers: Supplier[]; onSaved: () => void }) {
  const ws = useWs();
  const toast = useToast();
  const [busy, run] = useBusy();
  const blank = { productId: '', supplierId: '', unitPrice: '', currency: 'AED', fxToAed: '1', moq: '1', leadTimeDays: '', shipping: '0', duty: '5', clearance: '0', quality: 'estimate', notes: '' };
  const [f, setF] = useState(blank);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    await run(async () => {
      try {
        await api(`${ws}/products/${f.productId}/quotes`, { method: 'POST', body: {
          supplierId: f.supplierId, unitPrice: Number(f.unitPrice), currency: f.currency.toUpperCase(), fxToAed: Number(f.fxToAed), moq: Number(f.moq),
          leadTimeDays: f.leadTimeDays === '' ? null : Number(f.leadTimeDays), intlShippingPerUnitAed: Number(f.shipping), dutyRate: Number(f.duty) / 100,
          clearanceHandlingPerUnitAed: Number(f.clearance), quality: f.quality, notes: f.notes.trim() || null,
        } });
        toast({ kind: 'success', title: 'Quotation recorded', message: 'Landed cost and margin are now calculated.' });
        setF(blank);
        onSaved();
      } catch (e2) { setErr(e2 instanceof ApiError ? errMessage(e2) : 'Could not save the quotation'); }
    });
  }

  return (
    <Dialog open={open} onClose={onClose} title="Record a quotation" description="Enter what the supplier actually quoted. Mark it verified only when you hold their written quotation." wide
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" form="quote-form" type="submit" disabled={busy || !f.productId || !f.supplierId || f.unitPrice === ''} aria-busy={busy}>Save quotation</button></>}>
      <form id="quote-form" className="form inline" style={{ maxWidth: 'none' }} onSubmit={submit}>
        {err && <Notice kind="error">{err}</Notice>}
        <label>Product<select required value={f.productId} onChange={set('productId')} data-autofocus><option value="">Choose…</option>{products.filter((p) => !p.archivedAt).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>Supplier<select required value={f.supplierId} onChange={set('supplierId')}><option value="">Choose…</option>{suppliers.filter((s) => !s.archivedAt).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label>Unit price<input required type="number" step="0.0001" min="0" value={f.unitPrice} onChange={set('unitPrice')} /></label>
        <label>Currency<input required maxLength={3} value={f.currency} onChange={set('currency')} /></label>
        <label>Rate to AED<input required type="number" step="0.0001" min="0.0001" value={f.fxToAed} onChange={set('fxToAed')} /></label>
        <label>MOQ<input required type="number" min="1" value={f.moq} onChange={set('moq')} /></label>
        <label>Lead time (days)<input type="number" min="0" max="365" value={f.leadTimeDays} onChange={set('leadTimeDays')} /></label>
        <label>Shipping per unit (AED)<input type="number" step="0.01" min="0" value={f.shipping} onChange={set('shipping')} /></label>
        <label>Duty (%)<input type="number" step="0.1" min="0" max="100" value={f.duty} onChange={set('duty')} /></label>
        <label>Clearance per unit (AED)<input type="number" step="0.01" min="0" value={f.clearance} onChange={set('clearance')} /></label>
        <label>Status<select value={f.quality} onChange={set('quality')}><option value="estimate">Estimate</option><option value="assumption">Assumption (not a quotation)</option><option value="verified">Verified quotation</option></select></label>
        <label>Notes<input value={f.notes} onChange={set('notes')} placeholder="Open questions, terms" /></label>
      </form>
    </Dialog>
  );
}
