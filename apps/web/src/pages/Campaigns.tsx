import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, money } from '../api';
import { useAuth, useWs } from '../auth';
import type { Campaign, CampaignStatus, Objective } from '../types';
import { Async, CAMPAIGN_STATUS_LABEL, CampaignStatusBadge, Empty, SimulatedBadge, useAsync } from '../ui';

const STATUSES = Object.keys(CAMPAIGN_STATUS_LABEL) as CampaignStatus[];
const OBJECTIVES: { value: Objective; label: string }[] = [
  { value: 'sales', label: 'Sales' }, { value: 'leads', label: 'Leads' }, { value: 'traffic', label: 'Website traffic' }, { value: 'awareness', label: 'Awareness' },
];

export function Campaigns() {
  const ws = useWs();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const [objective, setObjective] = useState('');
  const [q, setQ] = useState('');
  const qs = new URLSearchParams();
  if (status) qs.set('status', status);
  if (objective) qs.set('objective', objective);
  if (q.trim()) qs.set('q', q.trim());
  const state = useAsync(() => api<{ campaigns: Campaign[] }>(`${ws}/campaigns?${qs}`), [ws, qs.toString()]);

  return (
    <>
      <div className="page-header">
        <div><h1>Campaigns</h1><p className="page-desc">Plan, approve and monitor campaigns. Anything that spends money needs an approval first.</p></div>
        {can('write') && <Link className="button primary-link" to="/campaigns/plan">Plan a campaign</Link>}
      </div>
      <div className="notice warn demo-banner"><strong>DEMO MODE.</strong> Campaigns are simulated. Nothing is published to Meta and no money is spent. Spend and results shown here are <SimulatedBadge /> numbers, not Meta account data.</div>
      <div className="filters row wrap">
        <label className="inline-label">Status
          <select value={status} onChange={(e) => { const p = new URLSearchParams(params); if (e.target.value) p.set('status', e.target.value); else p.delete('status'); setParams(p); }}>
            <option value="">All</option>{STATUSES.map((s) => <option key={s} value={s}>{CAMPAIGN_STATUS_LABEL[s]}</option>)}
          </select></label>
        <label className="inline-label">Objective
          <select value={objective} onChange={(e) => setObjective(e.target.value)}><option value="">All</option>{OBJECTIVES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
        <label className="inline-label">Search<input type="search" value={q} placeholder="Campaign or product" onChange={(e) => setQ(e.target.value)} /></label>
      </div>
      <Async state={state}>
        {({ campaigns }) => campaigns.length === 0 ? (
          <Empty>{status || objective || q ? 'No campaigns match these filters.' : 'No campaigns yet. Use "Plan a campaign" to create the first one.'}</Empty>
        ) : (
          <div className="table-wrap"><table>
            <thead><tr><th>Campaign</th><th>Product</th><th>Status</th><th>Budget</th><th>Simulated spend</th><th>Dates</th></tr></thead>
            <tbody>{campaigns.map((c) => (
              <tr key={c.id}>
                <td><Link to={`/campaigns/${c.id}`}>{c.name}</Link><div className="muted small">{OBJECTIVES.find((o) => o.value === c.objective)?.label} · version {c.version}</div></td>
                <td>{c.productName}</td>
                <td><CampaignStatusBadge status={c.status} /></td>
                <td>{money(c.dailyBudgetAed)} / day<div className="muted small">cap {money(c.totalBudgetCapAed)}</div></td>
                <td>{(c.simulatedSpendAed ?? 0) > 0 ? <>{money(c.simulatedSpendAed)} <div className="bar" aria-label={`${c.capUsedPct}% of cap`}><div style={{ width: `${Math.min(100, c.capUsedPct ?? 0)}%` }} /></div><span className="muted small">{c.capUsedPct}% of cap <SimulatedBadge /></span></> : <span className="muted">none</span>}</td>
                <td className="small">{c.startDate} to {c.endDate}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Async>
    </>
  );
}
