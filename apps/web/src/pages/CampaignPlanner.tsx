import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errMessage, money, pct } from '../api';
import { useAuth, useWs } from '../auth';
import type { Objective, PlanResponse, ProductRow } from '../types';
import { Async, Empty, Notice, SEVERITY_LABEL, useAsync } from '../ui';

const OBJECTIVES: { value: Objective; label: string }[] = [
  { value: 'sales', label: 'Sales' }, { value: 'leads', label: 'Leads' }, { value: 'traffic', label: 'Website traffic' }, { value: 'awareness', label: 'Awareness' },
];

export function CampaignPlanner() {
  const ws = useWs();
  const { can } = useAuth();
  const products = useAsync(() => api<{ products: ProductRow[] }>(`${ws}/products`), [ws]);
  const [productId, setProductId] = useState('');
  const [objective, setObjective] = useState<Objective>('sales');
  const [daily, setDaily] = useState('');
  const [days, setDays] = useState('');
  const [result, setResult] = useState<PlanResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!can('write')) return <Notice kind="error">Your role cannot plan campaigns.</Notice>;

  async function generate() {
    setBusy(true); setError(null); setResult(null);
    try {
      setResult(await api<PlanResponse>(`${ws}/marketing/plan`, {
        method: 'POST', body: { productId, objective, ...(daily ? { dailyBudgetAed: Number(daily) } : {}), ...(days ? { durationDays: Number(days) } : {}) },
      }));
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }

  return (
    <>
      <p><Link to="/campaigns">← Campaigns</Link></p>
      <div className="page-header"><div><h1>Plan a campaign</h1><p className="page-desc">A rule-based planner proposes copy, an audience and a budget from your catalogue and economics.</p></div></div>
      <div className="notice warn demo-banner"><strong>A proposal, not a promise.</strong> The planner suggests copy, an audience and a budget from your catalogue and product economics. Nothing is published or spent, and a campaign needs an administrator's approval before it can even be activated.</div>
      <section className="card">
        <div className="form inline">
          <label>Product
            <select value={productId} onChange={(e) => setProductId(e.target.value)}>
              <option value="">Choose a product…</option>
              {products.data?.products.map((p) => <option key={p.id} value={p.id}>{p.name} ({money(p.sellingPriceAed)})</option>)}
            </select></label>
          <label>Objective<select value={objective} onChange={(e) => setObjective(e.target.value as Objective)}>{OBJECTIVES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
          <label>Daily budget AED (optional)<input type="number" min="1" step="any" value={daily} onChange={(e) => setDaily(e.target.value)} /></label>
          <label>Days (optional)<input type="number" min="1" max="90" value={days} onChange={(e) => setDays(e.target.value)} /></label>
          <button className="primary" disabled={!productId || busy} onClick={generate}>{busy ? 'Planning…' : 'Generate plan'}</button>
        </div>
      </section>
      {error && <Notice kind="error">{error}</Notice>}
      {result && <Plan key={result.product.id + result.plan.budget.dailyAed} result={result} />}
    </>
  );
}

function Plan({ result }: { result: PlanResponse }) {
  const ws = useWs();
  const nav = useNavigate();
  const { plan, proposal, product, economics } = result;
  const [picked, setPicked] = useState<number[]>(plan.copyVariants.slice(0, 2).map((_, i) => i));
  const [name, setName] = useState(proposal.name);
  const [dailyBudget, setDailyBudget] = useState(String(proposal.dailyBudgetAed));
  const [cap, setCap] = useState(String(proposal.totalBudgetCapAed));
  const [start, setStart] = useState(proposal.startDate);
  const [end, setEnd] = useState(proposal.endDate);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = (i: number) => setPicked((p) => (p.includes(i) ? p.filter((x) => x !== i) : [...p, i]));

  async function create() {
    setBusy(true); setError(null);
    try {
      const created = await api<{ campaign: { id: string } }>(`${ws}/campaigns`, {
        method: 'POST',
        body: {
          name, objective: proposal.objective, productId: proposal.productId, dailyBudgetAed: Number(dailyBudget), totalBudgetCapAed: Number(cap), startDate: start, endDate: end,
          audience: { name: plan.audience.name, ageMin: plan.audience.ageMin, ageMax: plan.audience.ageMax, genders: plan.audience.genders, locations: plan.audience.locations, interests: plan.audience.interests, rationale: plan.audience.rationale },
          creatives: picked.map((i) => ({ name: plan.copyVariants[i]!.name, headline: plan.copyVariants[i]!.headline, primaryText: plan.copyVariants[i]!.primaryText, callToAction: plan.copyVariants[i]!.callToAction, brief: plan.creativeBriefs[0] ?? null })),
          planner: { provider: plan.provider, assumptions: plan.assumptions, missingInformation: plan.missingInformation },
        },
      });
      nav(`/campaigns/${created.campaign.id}`);
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }

  return (
    <>
      <div className="notice info"><strong>{plan.label}.</strong> Provider: {plan.provider}. Every price and product name below comes from your current catalogue.</div>

      <div className="grid two">
        <section className="card">
          <h2>{product.name}</h2>
          <table className="kv"><tbody>
            <tr><td>Selling price (incl. VAT), from the catalogue</td><td>{money(product.priceAed)}</td></tr>
            {economics ? <>
              <tr><td>Break-even CPA, from product economics</td><td>{money(economics.breakEvenCpaAed)}</td></tr>
              <tr><td>Estimated CPA (assumption)</td><td>{money(economics.estimatedCpaAed)}</td></tr>
              <tr><td>Gross margin</td><td>{pct(economics.grossMarginPct)}</td></tr>
            </> : <tr><td colSpan={2} className="muted">No supplier quote, so margin and break-even CPA are unknown.</td></tr>}
          </tbody></table>
          <h3>Risk warnings</h3>
          {plan.risks.length === 0 ? <p className="muted small">No warnings from the economics.</p> : (
            <ul className="risks">{plan.risks.map((r) => <li key={r.code} className={`risk ${r.severity}`}><strong>{SEVERITY_LABEL[r.severity]}:</strong> {r.message}</li>)}</ul>
          )}
        </section>
        <section className="card">
          <h2>Audience proposal</h2>
          <p><strong>{plan.audience.name}</strong></p>
          <p className="small">Ages {plan.audience.ageMin} to {plan.audience.ageMax} · {plan.audience.locations.join(', ')} · {plan.audience.interests.join(', ')}</p>
          <p className="muted small">{plan.audience.rationale}</p>
          <h3>Budget recommendation</h3>
          <p>{money(plan.budget.dailyAed)} per day for {plan.budget.durationDays} days, total cap {money(plan.budget.totalCapAed)}.</p>
          <p className="muted small">{plan.budget.rationale}</p>
        </section>
      </div>

      <section className="card">
        <h2>Ad copy variations</h2>
        <p className="muted small">Each variant is checked by the same claim rules that gate approval. Tick the ones to include. You can edit them after the draft is created.</p>
        {plan.copyVariants.length === 0 ? <Empty>No copy could be generated without making unsupported claims.</Empty> : plan.copyVariants.map((v, i) => (
          <div key={v.name} className="variant">
            <label className="inline-label"><input type="checkbox" checked={picked.includes(i)} onChange={() => toggle(i)} /> <strong>{v.name}</strong></label>
            <div className="ad-preview"><div className="headline">{v.headline}</div><div>{v.primaryText}</div><div className="muted small">Button: {v.callToAction.replace('_', ' ').toLowerCase()}</div></div>
            <div className="muted small">Based on: {v.claims.map((c) => `${c.kind.replace('_', ' ')} (${c.source})`).join(', ')}</div>
            {v.issues.map((x) => <div key={x.match} className="risk medium small">Warning: {x.message}</div>)}
          </div>
        ))}
        <h3>Creative briefs</h3>
        <ul>{plan.creativeBriefs.map((b, i) => <li key={i}>{b}</li>)}</ul>
      </section>

      <div className="grid two">
        <section className="card">
          <h2>Assumptions</h2>
          <ul>{plan.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul>
        </section>
        <section className="card">
          <h2>Missing information</h2>
          <ul>{plan.missingInformation.map((a, i) => <li key={i}>{a}</li>)}</ul>
        </section>
      </div>

      <section className="card">
        <h2>Create a draft campaign</h2>
        {error && <Notice kind="error">{error}</Notice>}
        <div className="form inline">
          <label>Campaign name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={160} /></label>
          <label>Daily budget (AED)<input type="number" min="1" step="any" value={dailyBudget} onChange={(e) => setDailyBudget(e.target.value)} /></label>
          <label>Total spend cap (AED)<input type="number" min="1" step="any" value={cap} onChange={(e) => setCap(e.target.value)} /></label>
          <label>Start date<input type="date" value={start} onChange={(e) => setStart(e.target.value)} /></label>
          <label>End date<input type="date" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
          <button className="primary" disabled={busy || !name.trim()} onClick={create}>{busy ? 'Creating…' : 'Create draft campaign'}</button>
        </div>
        <p className="muted small">This creates a draft only. It must be reviewed, submitted and approved before it can run, and even then it runs in demo mode.</p>
      </section>
    </>
  );
}
