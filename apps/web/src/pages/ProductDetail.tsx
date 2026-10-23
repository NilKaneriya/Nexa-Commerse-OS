import { useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError, money, pct } from '../api';
import { useAuth, useWs } from '../auth';
import { useCrumbTail } from '../components/AppShell';
import { useBusy, useToast } from '../components/Feedback';
import { PageHeader, SourceTag, StatusPill } from '../components/Primitives';
import { WorkflowProgress } from '../components/Workflow';
import type { Assumptions, DataQuality, Economics, ProductDetail, Supplier, WorkflowResponse } from '../types';
import { Async, BandBadge, Empty, fmtDate, Notice, QualityBadge, useAsync } from '../ui';
import { useConfirm } from '../components/Dialog';

const DEFAULTS: Assumptions = {
  packagingAed: 2, lastMileDeliveryAed: 15, returnShippingAed: 15, vatRate: 0.05, paymentFeeRate: 0.03,
  paymentFeeFixedAed: 1, returnRate: 0.1, adCostPerClickAed: 1, conversionRate: 0.03,
};

const FIELDS: { key: keyof Assumptions; label: string; percent?: boolean }[] = [
  { key: 'packagingAed', label: 'Packaging (AED)' },
  { key: 'lastMileDeliveryAed', label: 'Last-mile delivery (AED)' },
  { key: 'returnShippingAed', label: 'Return shipping (AED)' },
  { key: 'vatRate', label: 'VAT (%)', percent: true },
  { key: 'paymentFeeRate', label: 'Payment/COD fee (%)', percent: true },
  { key: 'paymentFeeFixedAed', label: 'Fixed payment fee (AED)' },
  { key: 'returnRate', label: 'Return rate (%)', percent: true },
  { key: 'adCostPerClickAed', label: 'Ad cost per click (AED)' },
  { key: 'conversionRate', label: 'Click→order conversion (%)', percent: true },
];

export function ProductDetailPage() {
  const { id = '' } = useParams();
  const ws = useWs();
  const state = useAsync(() => api<ProductDetail>(`${ws}/products/${id}`), [ws, id]);
  const wf = useAsync(() => api<WorkflowResponse>(`${ws}/products/${id}/workflow`), [ws, id]);
  const refresh = () => { state.reload(); wf.reload(); };
  useCrumbTail(state.data?.product.name);

  return (
    <Async state={state}>
      {(d) => (
        <>
          <p><Link to="/products">← Products</Link></p>
          <PageHeader
            title={d.product.name}
            description={<>{d.product.sku}{d.product.category ? ` · ${d.product.category}` : ''} · selling price {money(d.product.sellingPriceAed)} incl. VAT <SourceTag kind="real" label="Catalogue price" /></>}
            meta={<StatusPill tone={d.product.status === 'approved' || d.product.status === 'active' ? 'ok' : d.product.status === 'rejected' ? 'danger' : 'info'}>Status: {d.product.status}</StatusPill>}
            actions={<DiscoveryActions detail={d} onChange={refresh} />}
          />
          {wf.data && <WorkflowProgress stages={wf.data.stages} compact title="This product's journey" />}
          {d.product.archivedAt && <Notice kind="info">This product is archived. It is excluded from scoring and new data entry. Restore it to make changes.</Notice>}
          <ProductActions detail={d} onChange={refresh} />
          {d.quotes.length === 0 ? (
            <Notice kind="info">Add a supplier quote below to calculate landed cost, margin and break-even CPA.</Notice>
          ) : (
            <EconomicsPanel productId={id} quotes={d.quotes} archived={Boolean(d.product.archivedAt)} onSaved={refresh} />
          )}
          <div id="quotes"><Quotes detail={d} onChange={refresh} /></div>
          <EvidenceList detail={d} onChange={refresh} />
          {d.scoreHistory.length > 0 && (
            <section className="card">
              <h2>Saved score history</h2>
              <ul className="list">
                {d.scoreHistory.map((s, i) => (
                  <li key={i}><span>{fmtDate(s.computedAt)} · by {s.computedBy}</span><span><strong>{s.total.toFixed(1)}</strong> <BandBadge band={s.band} /></span></li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </Async>
  );
}

function EconomicsPanel({ productId, quotes, archived, onSaved }: { productId: string; quotes: ProductDetail['quotes']; archived: boolean; onSaved: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const [draft, setDraft] = useState<Record<keyof Assumptions, string>>(
    () => Object.fromEntries(FIELDS.map((f) => [f.key, String(f.percent ? DEFAULTS[f.key] * 100 : DEFAULTS[f.key])])) as Record<keyof Assumptions, string>);
  const [applied, setApplied] = useState<Assumptions>(DEFAULTS);
  const [quoteId, setQuoteId] = useState('');
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const toAssumptions = (): Assumptions =>
    Object.fromEntries(FIELDS.map((f) => [f.key, Number(draft[f.key]) / (f.percent ? 100 : 1)])) as unknown as Assumptions;

  const qs = new URLSearchParams(Object.entries(applied).map(([k, v]) => [k, String(v)]));
  if (quoteId) qs.set('quoteId', quoteId);
  const econ = useAsync(() => api<Economics>(`${ws}/products/${productId}/economics?${qs}`), [ws, productId, qs.toString(), quotes.length]);

  async function save() {
    setMsg(null);
    try {
      await api(`${ws}/products/${productId}/score`, { method: 'POST', body: applied });
      setMsg({ kind: 'success', text: 'Score snapshot saved.' });
      onSaved();
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to save' });
    }
  }

  return (
    <section className="card">
      <h2>Economics and score</h2>
      <p className="muted small">Figures use the assumptions below. Change them and recalculate to test scenarios. Nothing here guarantees sales.</p>
      <div className="form inline">
        <label>Quote used
          <select value={quoteId} onChange={(e) => setQuoteId(e.target.value)}>
            <option value="">Lowest landed cost (automatic)</option>
            {quotes.map((q) => <option key={q.id} value={q.id}>{q.supplierName}: {q.unitPrice} {q.currency}</option>)}
          </select>
        </label>
        {FIELDS.map((f) => (
          <label key={f.key}>{f.label}
            <input type="number" step="any" min="0" value={draft[f.key]} onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })} />
          </label>
        ))}
        <button onClick={() => setApplied(toAssumptions())}>Recalculate</button>
      </div>

      <Async state={econ}>
        {(e) => (
          <div className="grid two">
            <div>
              <h3>Cost breakdown (per unit)</h3>
              <table className="kv">
                <tbody>
                  <tr><td>Product cost ({e.quote.unitPrice} {e.quote.currency})</td><td>{money(e.costs.productCostAed)}</td></tr>
                  <tr><td>International shipping</td><td>{money(e.costs.intlShippingAed)}</td></tr>
                  <tr><td>Customs duty</td><td>{money(e.costs.dutyAed)}</td></tr>
                  <tr><td>Clearance and handling</td><td>{money(e.costs.clearanceHandlingAed)}</td></tr>
                  <tr className="sum"><td>Landed cost</td><td>{money(e.costs.landedCostAed)}</td></tr>
                  <tr><td>Net revenue (excl. VAT)</td><td>{money(e.costs.netRevenueAed)}</td></tr>
                  <tr><td>Payment/COD fees</td><td>{money(e.costs.paymentFeesAed)}</td></tr>
                  <tr><td>Packaging + last-mile</td><td>{money(e.costs.packagingAed + e.costs.lastMileDeliveryAed)}</td></tr>
                  <tr className="sum"><td>Gross profit</td><td>{money(e.costs.grossProfitAed)} ({pct(e.costs.grossMarginPct)})</td></tr>
                  <tr><td>Expected profit after returns</td><td>{money(e.costs.expectedProfitAed)}</td></tr>
                  <tr className="sum"><td>Break-even CPA</td><td>{money(e.costs.breakEvenCpaAed)}</td></tr>
                  <tr><td>Estimated CPA <QualityBadge q="assumption" /></td><td>{money(e.costs.estimatedCpaAed)}</td></tr>
                  <tr className="sum"><td>Net profit per order after ads</td><td className={(e.costs.netProfitPerOrderAed ?? 0) < 0 ? 'neg' : 'pos'}>{money(e.costs.netProfitPerOrderAed)}</td></tr>
                  <tr><td>Break-even ROAS</td><td>{e.costs.breakEvenRoas ?? 'n/a'}</td></tr>
                </tbody>
              </table>
            </div>
            <div>
              <h3>Score {e.score.total.toFixed(1)}/100 <BandBadge band={e.score.band} /></h3>
              <p className="muted small">Confidence {(e.score.confidence * 100).toFixed(0)}% (share of inputs backed by verified data).</p>
              <ul className="factors">
                {e.score.factors.map((f) => (
                  <li key={f.key}>
                    <div className="row between"><strong>{f.label}</strong><span>{f.points.toFixed(1)} / {f.weight} <QualityBadge q={f.quality as DataQuality} /></span></div>
                    <div className="bar"><div style={{ width: `${(f.points / f.weight) * 100}%` }} /></div>
                    <div className="muted small">{f.explanation}</div>
                  </li>
                ))}
              </ul>
              <ul className="caveats">{e.score.caveats.map((c, i) => <li key={i}>{c}</li>)}</ul>
              {can('write') && !archived && <button onClick={save}>Save score snapshot</button>}
              {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
            </div>
          </div>
        )}
      </Async>
    </section>
  );
}

function Quotes({ detail, onChange }: { detail: ProductDetail; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const suppliers = useAsync(() => api<{ suppliers: Supplier[] }>(`${ws}/suppliers`), [ws]);
  const [f, setF] = useState({ supplierId: '', unitPrice: '', currency: 'USD', fxToAed: '3.6725', ship: '0', duty: '5', clearance: '0', lead: '', quality: 'estimate' as DataQuality });
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      await api(`${ws}/products/${detail.product.id}/quotes`, {
        method: 'POST',
        body: {
          supplierId: f.supplierId, unitPrice: Number(f.unitPrice), currency: f.currency.toUpperCase(), fxToAed: Number(f.fxToAed),
          intlShippingPerUnitAed: Number(f.ship), dutyRate: Number(f.duty) / 100, clearanceHandlingPerUnitAed: Number(f.clearance),
          leadTimeDays: f.lead === '' ? null : Number(f.lead), quality: f.quality,
        },
      });
      setF({ ...f, unitPrice: '' });
      onChange();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? [e2.message, ...(e2.issues ?? []).map((i) => `${i.path}: ${i.message}`)].join(' · ') : 'Failed');
    }
  }

  return (
    <section className="card">
      <h2>Supplier quotes</h2>
      {detail.quotes.length === 0 ? <Empty>No quotes yet.</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Supplier</th><th>Unit price</th><th>FX→AED</th><th>Shipping/unit</th><th>Duty</th><th>Lead time</th><th>Data</th></tr></thead>
          <tbody>{detail.quotes.map((q) => (
            <tr key={q.id}><td>{q.supplierName}</td><td>{q.unitPrice} {q.currency}</td><td>{q.fxToAed}</td><td>{money(q.intlShippingPerUnitAed)}</td>
              <td>{pct(q.dutyRate)}</td><td>{q.leadTimeDays ?? 'n/a'} d</td><td><QualityBadge q={q.quality} /></td></tr>
          ))}</tbody></table></div>
      )}
      {can('write') && !detail.product.archivedAt && (
        <Async state={suppliers}>
          {({ suppliers: list }) => list.length === 0 ? <Notice kind="info">Add a supplier first (Suppliers page).</Notice> : (
            <form className="form inline" onSubmit={submit}>
              {err && <Notice kind="error">{err}</Notice>}
              <label>Supplier<select required value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>
                <option value="">Select…</option>{list.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
              <label>Unit price<input type="number" step="any" min="0" required value={f.unitPrice} onChange={(e) => setF({ ...f, unitPrice: e.target.value })} /></label>
              <label>Currency<input value={f.currency} maxLength={3} minLength={3} required onChange={(e) => setF({ ...f, currency: e.target.value })} /></label>
              <label>FX to AED<input type="number" step="any" min="0" required value={f.fxToAed} onChange={(e) => setF({ ...f, fxToAed: e.target.value })} /></label>
              <label>Shipping/unit (AED)<input type="number" step="any" min="0" value={f.ship} onChange={(e) => setF({ ...f, ship: e.target.value })} /></label>
              <label>Duty (%)<input type="number" step="any" min="0" max="100" value={f.duty} onChange={(e) => setF({ ...f, duty: e.target.value })} /></label>
              <label>Clearance/unit (AED)<input type="number" step="any" min="0" value={f.clearance} onChange={(e) => setF({ ...f, clearance: e.target.value })} /></label>
              <label>Lead time (days)<input type="number" min="0" value={f.lead} onChange={(e) => setF({ ...f, lead: e.target.value })} /></label>
              <label>Data quality<select value={f.quality} onChange={(e) => setF({ ...f, quality: e.target.value as DataQuality })}>
                <option value="verified">verified (written quote)</option><option value="estimate">estimate</option><option value="assumption">assumption</option></select></label>
              <button className="primary">Add quote</button>
            </form>
          )}
        </Async>
      )}
    </section>
  );
}

function EvidenceList({ detail, onChange }: { detail: ProductDetail; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const [f, setF] = useState({ kind: 'search_volume', label: '', strength: '60', quality: 'estimate' as DataQuality, source: '' });
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      await api(`${ws}/products/${detail.product.id}/evidence`, {
        method: 'POST', body: { kind: f.kind, label: f.label, strength: Number(f.strength) / 100, quality: f.quality, source: f.source || null },
      });
      setF({ ...f, label: '', source: '' });
      onChange();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : 'Failed');
    }
  }

  return (
    <section className="card">
      <h2>Demand evidence</h2>
      <p className="muted small">Mark each item verified (you can show the source), estimate, or assumption. Weak evidence lowers the score's confidence.</p>
      {detail.evidence.length === 0 ? <Empty>No evidence recorded yet.</Empty> : (
        <ul className="list">{detail.evidence.map((ev) => (
          <li key={ev.id}><span>{ev.label} <span className="muted small">({ev.kind}{ev.source ? `, ${ev.source}` : ''})</span></span>
            <span>{(ev.strength * 100).toFixed(0)}% <QualityBadge q={ev.quality} /></span></li>
        ))}</ul>
      )}
      {can('write') && !detail.product.archivedAt && (
        <form className="form inline" onSubmit={submit}>
          {err && <Notice kind="error">{err}</Notice>}
          <label>Type<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            {['search_volume', 'competitor_listing', 'marketplace_sales', 'social', 'other'].map((k) => <option key={k}>{k}</option>)}</select></label>
          <label>What you found<input required value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} maxLength={300} /></label>
          <label>Demand strength (0–100)<input type="number" min="0" max="100" required value={f.strength} onChange={(e) => setF({ ...f, strength: e.target.value })} /></label>
          <label>Data quality<select value={f.quality} onChange={(e) => setF({ ...f, quality: e.target.value as DataQuality })}>
            <option value="verified">verified</option><option value="estimate">estimate</option><option value="assumption">assumption</option></select></label>
          <label>Source<input value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })} maxLength={500} /></label>
          <button className="primary">Add evidence</button>
        </form>
      )}
    </section>
  );
}

const STATUSES = ['idea', 'researching', 'approved', 'rejected', 'active'] as const;

function ProductActions({ detail, onChange }: { detail: ProductDetail; onChange: () => void }) {
  const ws = useWs();
  const confirm = useConfirm();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const p = detail.product;
  const [editing, setEditing] = useState(params.get('edit') === '1' && !p.archivedAt);
  const [f, setF] = useState({
    sku: p.sku, name: p.name, category: p.category ?? '', description: p.description ?? '',
    sellingPriceAed: String(p.sellingPriceAed), status: p.status,
    competitionLevel: p.competitionLevel === null ? '' : String(Math.round(p.competitionLevel * 100)),
  });
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  if (!can('write')) return null;

  const closeEdit = () => { setEditing(false); if (params.has('edit')) { params.delete('edit'); setParams(params, { replace: true }); } };

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api(`${ws}/products/${p.id}`, {
        method: 'PATCH',
        body: {
          sku: f.sku, name: f.name, category: f.category || null, description: f.description || null,
          sellingPriceAed: Number(f.sellingPriceAed), status: f.status,
          competitionLevel: f.competitionLevel === '' ? null : Number(f.competitionLevel) / 100,
        },
      });
      closeEdit();
      setMsg({ kind: 'success', text: 'Product updated.' });
      onChange();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof ApiError ? [err.message, ...(err.issues ?? []).map((i) => `${i.path}: ${i.message}`)].join(' · ') : 'Failed' });
    } finally {
      setBusy(false);
    }
  }

  async function setArchived(archive: boolean) {
    if (archive && !(await confirm({ title: `Archive "${p.name}"?`, message: 'It will be hidden and excluded from scoring. Nothing is deleted and you can restore it.', confirmLabel: 'Yes, archive', tone: 'danger' }))) return;
    setMsg(null);
    try {
      await api(`${ws}/products/${p.id}/${archive ? 'archive' : 'restore'}`, { method: 'POST' });
      closeEdit();
      setMsg({ kind: 'success', text: archive ? 'Product archived.' : 'Product restored.' });
      onChange();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Failed' });
    }
  }

  return (
    <>
      <div className="row wrap">
        {!p.archivedAt && !editing && <button onClick={() => { setEditing(true); setMsg(null); }}>Edit product</button>}
        {p.archivedAt ? <button onClick={() => setArchived(false)}>Restore product</button> : <button onClick={() => setArchived(true)}>Archive product</button>}
      </div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {editing && !p.archivedAt && (
        <form className="card form" onSubmit={save}>
          <h2>Edit product</h2>
          <label>SKU<input required value={f.sku} maxLength={64} onChange={(e) => setF({ ...f, sku: e.target.value })} /></label>
          <label>Name<input required value={f.name} maxLength={200} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>Category<input value={f.category} maxLength={100} onChange={(e) => setF({ ...f, category: e.target.value })} /></label>
          <label>Description<input value={f.description} maxLength={4000} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          <label>Selling price incl. VAT (AED)<input type="number" step="0.01" min="0.01" required value={f.sellingPriceAed} onChange={(e) => setF({ ...f, sellingPriceAed: e.target.value })} /></label>
          <label>Status<select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>{STATUSES.map((s) => <option key={s}>{s}</option>)}</select></label>
          <label>Competition 0–100 (your assumption)<input type="number" min="0" max="100" value={f.competitionLevel} onChange={(e) => setF({ ...f, competitionLevel: e.target.value })} /></label>
          <div className="row">
            <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</button>
            <button type="button" onClick={closeEdit}>Cancel</button>
          </div>
        </form>
      )}
    </>
  );
}

/** Shortlisting and the start of supplier validation. Both are real actions: one updates the product status, the other jumps to the quote form. */
function DiscoveryActions({ detail, onChange }: { detail: ProductDetail; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const toast = useToast();
  const [busy, run] = useBusy();
  const p = detail.product;
  if (p.archivedAt) return null;
  const hasVerified = detail.quotes.some((q) => q.quality === 'verified');
  const shortlist = () => run(async () => {
    try {
      await api(`${ws}/products/${p.id}`, { method: 'PATCH', body: { status: 'researching' } });
      toast({ kind: 'success', title: 'Shortlisted', message: `${p.name} is now being researched.` });
      onChange();
    } catch (e) { toast({ kind: 'error', title: 'Could not shortlist', message: e instanceof Error ? e.message : 'Failed' }); }
  });
  return (
    <>
      {can('write') && p.status === 'idea' && <button disabled={busy} aria-busy={busy} onClick={shortlist}>Shortlist product</button>}
      {!hasVerified && <a className="button primary-link" href="#quotes">{detail.quotes.length === 0 ? 'Start supplier validation' : 'Verify a supplier quote'}</a>}
      {hasVerified && <Link className="button primary-link" to="/campaigns/plan">Plan a campaign</Link>}
    </>
  );
}
