import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError, errMessage, fmtDateTime, money, timeAgo } from '../api';
import { useAuth, useWs } from '../auth';
import { Dialog, useConfirm } from '../components/Dialog';
import { EmptyState, useBusy, useToast } from '../components/Feedback';
import { Icon } from '../components/Icon';
import { nextActionFor } from '../components/productNext';
import { PageHeader, SourceTag, StatusPill } from '../components/Primitives';
import { SortTh, useSort } from '../components/useSort';
import type { IntegrationInfo, ProductRow, Run } from '../types';
import { Async, BandBadge, Notice, useAsync } from '../ui';

type Filter = 'active' | 'archived' | 'all';
const ACCESSORS = {
  name: (p: ProductRow) => p.name.toLowerCase(), price: (p: ProductRow) => p.sellingPriceAed, margin: (p: ProductRow) => p.economics?.marginPct ?? null,
  cpa: (p: ProductRow) => p.economics?.breakEvenCpaAed ?? null, score: (p: ProductRow) => p.latestScore?.total ?? null, evidence: (p: ProductRow) => p.latestEvidenceAt,
};
const SUPPLIER: Record<ProductRow['supplierStatus'], { tone: 'muted' | 'warn' | 'ok'; label: string }> = {
  none: { tone: 'muted', label: 'No supplier quote' }, unverified: { tone: 'warn', label: 'Quote unverified' }, verified: { tone: 'ok', label: 'Quote verified' },
};

export function Products() {
  const ws = useWs();
  const { can } = useAuth();
  const nav = useNavigate();
  const confirm = useConfirm();
  const [filter, setFilter] = useState<Filter>('active');
  const [category, setCategory] = useState('');
  const [q, setQ] = useState('');
  const state = useAsync(() => api<{ products: ProductRow[] }>(`${ws}/products?archived=${filter}`), [ws, filter]);
  const [picked, setPicked] = useState<string[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [researchOpen, setResearchOpen] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const all = state.data?.products ?? [];
  const categories = useMemo(() => [...new Set(all.map((p) => p.category).filter((c): c is string => !!c))].sort(), [all]);
  const filtered = useMemo(() => all.filter((p) => (!category || p.category === category) && (!q.trim() || `${p.name} ${p.sku} ${p.category ?? ''}`.toLowerCase().includes(q.trim().toLowerCase()))), [all, category, q]);
  const { sorted, sort, toggle } = useSort(filtered, ACCESSORS, { key: 'score', dir: 'desc' });

  const togglePick = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length < 5 ? [...p, id] : p));

  async function setArchived(p: ProductRow, archive: boolean) {
    if (archive && !(await confirm({ title: `Archive "${p.name}"?`, message: 'It will be hidden and excluded from scoring. Nothing is deleted and you can restore it.', confirmLabel: 'Yes, archive', tone: 'danger' }))) return;
    setMsg(null);
    try {
      await api(`${ws}/products/${p.id}/${archive ? 'archive' : 'restore'}`, { method: 'POST' });
      setPicked((x) => x.filter((id) => id !== p.id));
      setMsg({ kind: 'success', text: `${p.name} ${archive ? 'archived' : 'restored'}.` });
      state.reload();
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Failed' });
    }
  }

  return (
    <>
      <PageHeader
        title="Product Discovery"
        description="Products you are researching, ranked by evidence, margin and competition. Each row shows what is known, what is missing and the next step."
        actions={<>
          <button onClick={() => setResearchOpen(true)}><Icon name="spark" className="icon-sm" /> Start research</button>
          <button disabled={picked.length < 2} onClick={() => nav(`/products/compare?ids=${picked.join(',')}`)}>Compare selected ({picked.length})</button>
          {can('write') && <Link className="button" to="/products/import">Import quotes (CSV)</Link>}
          {can('write') && <button className="primary" onClick={() => setShowForm((s) => !s)}>{showForm ? 'Close' : 'Add product'}</button>}
        </>}
      />
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {showForm && <ProductForm onDone={() => { setShowForm(false); setMsg({ kind: 'success', text: 'Product added.' }); state.reload(); }} />}

      <ResearchStatus />

      <div className="toolbar">
        <label>Region<select aria-label="Target region" defaultValue="AE"><option value="AE">United Arab Emirates (AED)</option></select></label>
        <label>Category<select aria-label="Category" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">All categories</option>{categories.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="grow">Search<input type="search" value={q} placeholder="Name, SKU or category" onChange={(e) => setQ(e.target.value)} /></label>
        <label>Show
          <select value={filter} onChange={(e) => { setFilter(e.target.value as Filter); setPicked([]); }}>
            <option value="active">Active</option><option value="archived">Archived</option><option value="all">All</option>
          </select>
        </label>
      </div>

      <Async state={state}>
        {() =>
          all.length === 0 ? (
            <div className="card"><EmptyState icon="discover" title={filter === 'archived' ? 'No archived products' : 'No products yet'} action={filter !== 'archived' && can('write') ? <button className="primary" onClick={() => setShowForm(true)}>Add your first product</button> : undefined}>
              {filter === 'archived' ? 'Archived products appear here.' : 'Add a product idea, then record demand evidence and a supplier quote. Nexa will rank it and show what is still missing.'}
            </EmptyState></div>
          ) : filtered.length === 0 ? (
            <div className="card"><EmptyState icon="search" title="No products match these filters">Clear the category or search to see everything.</EmptyState></div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr>
                  <th><span className="sr-only">Select</span></th>
                  <SortTh label="Product" k="name" sort={sort} toggle={toggle} />
                  <SortTh label="Price (incl. VAT)" k="price" sort={sort} toggle={toggle} />
                  <th>Supplier</th>
                  <SortTh label="Margin" k="margin" sort={sort} toggle={toggle} />
                  <SortTh label="Score" k="score" sort={sort} toggle={toggle} />
                  <SortTh label="Evidence" k="evidence" sort={sort} toggle={toggle} />
                  <th>Next step</th>
                  <th><span className="sr-only">Actions</span></th>
                </tr></thead>
                <tbody>
                  {sorted.map((p) => {
                    const next = nextActionFor(p);
                    const sup = SUPPLIER[p.supplierStatus];
                    return (
                      <tr key={p.id} className={p.archivedAt ? 'archived-row' : ''}>
                        <td><input type="checkbox" aria-label={`Select ${p.name}`} checked={picked.includes(p.id)} onChange={() => togglePick(p.id)} /></td>
                        <td><Link to={`/products/${p.id}`}>{p.name}</Link>{p.archivedAt && <span className="badge"> archived</span>}
                          <div className="muted small">{p.sku}{p.category ? ` · ${p.category}` : ''} · {p.status}</div>
                          {p.competitionLevel !== null && <div className="muted small">Competition {Math.round(p.competitionLevel * 100)}% <SourceTag kind={p.competitionQuality} /></div>}</td>
                        <td>{money(p.sellingPriceAed)}<div className="muted small">catalogue price</div></td>
                        <td><StatusPill tone={sup.tone}>{sup.label}</StatusPill><div className="muted small">{p.quoteCount} quote(s)</div></td>
                        <td>{p.economics
                          ? <><strong className={p.economics.marginPct < 0 ? 'neg' : ''}>{(p.economics.marginPct * 100).toFixed(1)}%</strong> <SourceTag kind={p.economics.basis} />
                              <div className="muted small">Break-even CPA {money(p.economics.breakEvenCpaAed)}{!p.economics.shippingEntered && <> · <span className="neg">shipping missing</span></>}</div></>
                          : <span className="muted small">Needs a quote</span>}</td>
                        <td>{p.latestScore ? <><strong>{p.latestScore.total.toFixed(1)}</strong> <BandBadge band={p.latestScore.band} /><div className="muted small">Confidence {Math.round(p.latestScore.confidence * 100)}%</div></> : <span className="muted">not scored</span>}</td>
                        <td>{p.evidenceCount}<div className="muted small">{p.latestEvidenceAt ? timeAgo(p.latestEvidenceAt) : 'none yet'}</div></td>
                        <td><Link className="next-step" to={next.to}>{next.label} <Icon name="arrowRight" className="icon-sm" style={{ verticalAlign: '-2px' }} /></Link></td>
                        <td className="actions">
                          {can('write') && !p.archivedAt && <Link className="button" to={`/products/${p.id}?edit=1`}>Edit</Link>}
                          {can('write') && (p.archivedAt
                            ? <button onClick={() => setArchived(p, false)}>Restore</button>
                            : <button onClick={() => setArchived(p, true)}>Archive</button>)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        }
      </Async>
      <p className="muted small">Margin and break-even CPA come from the cheapest supplier quote and your catalogue price. They are labelled by what backs them: verified quotation, estimate or assumption. Missing values are shown as missing, never filled in.</p>
      <ResearchDialog open={researchOpen} onClose={() => setResearchOpen(false)} />
    </>
  );
}

/** The latest score-refresh job, read from the real workflow runs. It polls only while a job is actually running. */
function ResearchStatus() {
  const ws = useWs();
  const state = useAsync(() => api<{ runs: Run[] }>(`${ws}/automation/workflows`), [ws]);
  const run = state.data?.runs.find((r) => r.workflowKey === 'product-rescore');
  const active = run?.status === 'running' || run?.status === 'queued';
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(state.reload, 3000);
    return () => window.clearInterval(t);
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!run) return null;
  const tone = run.status === 'succeeded' ? 'ok' : run.status === 'failed' ? 'danger' : 'info';
  return (
    <div className="notice info" role="status" aria-live="polite" style={{ display: 'flex', gap: '.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
      <StatusPill tone={tone}>Score refresh {run.status}</StatusPill>
      <span>{run.status === 'succeeded' ? `${run.result?.scored ?? 0} product(s) scored` : run.status === 'failed' ? run.error ?? 'The job failed' : 'Working…'} · started {fmtDateTime(run.startedAt)}</span>
      <Link to="/automation" className="small">Job history</Link>
    </div>
  );
}

function ResearchDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const toast = useToast();
  const [busy, run] = useBusy();
  const integrations = useAsync(() => (open ? api<{ integrations: IntegrationInfo[] }>(`${ws}/integrations`) : Promise.resolve({ integrations: [] as IntegrationInfo[] })), [ws, open]);
  const n8n = integrations.data?.integrations.find((i) => i.provider === 'n8n');

  const refresh = () => run(async () => {
    try {
      await api(`${ws}/automation/workflows/product-rescore/run`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() } });
      toast({ kind: 'success', title: 'Score refresh started', message: 'The job runs in n8n. Its status appears above the table.' });
      onClose();
    } catch (e) { toast({ kind: 'error', title: 'Could not start the refresh', message: errMessage(e) }); }
  });

  return (
    <Dialog open={open} onClose={onClose} title="Start research" description="Choose a research source. Only sources that are really available can be used." wide
      footer={<><button onClick={onClose}>Close</button>{can('admin') && <button className="primary" disabled={busy || n8n?.connected === false} aria-busy={busy} onClick={refresh}>Refresh scores now</button>}</>}>
      <ul className="list">
        <li><span><strong>Manual entry and evidence</strong><div className="muted small">Add a product and record demand and competition evidence yourself.</div></span><StatusPill tone="ok">Available</StatusPill></li>
        <li><span><strong>Supplier quotation import (CSV)</strong><div className="muted small">Import quotations so cost and margin can be calculated.</div></span><StatusPill tone="ok">Available</StatusPill></li>
        <li><span><strong>Score refresh (n8n job)</strong><div className="muted small">Re-scores the products you already track from the evidence and quotes on record.</div></span>{n8n?.connected ? <StatusPill tone="ok">Available</StatusPill> : <StatusPill tone="danger">n8n not reachable</StatusPill>}</li>
        <li><span><strong>Marketplace and trend research</strong><div className="muted small">Finding new products from marketplaces, search trends and competitor listings needs a research data provider. None is connected, so Nexa cannot discover products automatically and will not invent results.</div></span><StatusPill tone="muted">Not configured</StatusPill></li>
      </ul>
      <p className="muted small" style={{ marginBottom: 0 }}>{can('admin') ? 'Refresh scores now re-scores existing products. It does not search for new ones.' : 'Starting a score refresh needs an admin or owner.'} See <Link to="/integrations" onClick={onClose}>Integrations</Link> for what a research source would need.</p>
    </Dialog>
  );
}

function ProductForm({ onDone }: { onDone: () => void }) {
  const ws = useWs();
  const [f, setF] = useState({ sku: '', name: '', category: '', sellingPriceAed: '', competitionLevel: '' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`${ws}/products`, {
        method: 'POST',
        body: {
          sku: f.sku, name: f.name, category: f.category || null, sellingPriceAed: Number(f.sellingPriceAed),
          competitionLevel: f.competitionLevel === '' ? null : Number(f.competitionLevel) / 100, competitionQuality: 'assumption',
        },
      });
      onDone();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? [e2.message, ...(e2.issues ?? []).map((i) => `${i.path}: ${i.message}`)].join(' · ') : 'Failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={submit}>
      {err && <Notice kind="error">{err}</Notice>}
      <label>SKU<input value={f.sku} onChange={set('sku')} required maxLength={64} /></label>
      <label>Name<input value={f.name} onChange={set('name')} required maxLength={200} /></label>
      <label>Category<input value={f.category} onChange={set('category')} maxLength={100} /></label>
      <label>Selling price incl. VAT (AED)<input type="number" step="0.01" min="0.01" value={f.sellingPriceAed} onChange={set('sellingPriceAed')} required /></label>
      <label>Competition 0–100 (your assumption)<input type="number" min="0" max="100" value={f.competitionLevel} onChange={set('competitionLevel')} /></label>
      <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save product'}</button>
    </form>
  );
}
