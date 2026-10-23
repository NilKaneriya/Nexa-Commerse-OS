import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, errMessage, money } from '../api';
import { useAuth, useWs } from '../auth';
import type { MarketingSettings, ProviderInfo, ReportResponse } from '../types';
import { Async, CampaignStatusBadge, Empty, Notice, SimulatedBadge, useAsync } from '../ui';

export function MarketingReport() {
  const ws = useWs();
  const [days, setDays] = useState(30);
  const report = useAsync(() => api<ReportResponse>(`${ws}/marketing/report?days=${days}`), [ws, days]);
  const provider = useAsync(() => api<ProviderInfo>(`${ws}/marketing/provider`), [ws]);

  return (
    <>
      <div className="page-header"><div><h1>Ad performance <SimulatedBadge /></h1><p className="page-desc">Performance of campaigns. Every number here is simulated until a real ad account is connected.</p></div>
        <label className="inline-label">Period
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option></select></label>
      </div>
      <div className="notice warn demo-banner"><strong>SIMULATED.</strong> Every number on this page is generated for demonstration. It is not Meta account data, and no money was spent. Real Meta results will be reported separately once an authorised account is connected.</div>
      <Async state={report}>
        {(r) => (
          <>
            <div className="tiles">
              <div className="tile"><div className="muted small">Spend</div><div className="tile-value">{money(r.totals.spendAed)}</div></div>
              <div className="tile"><div className="muted small">Impressions</div><div className="tile-value">{r.totals.impressions.toLocaleString()}</div></div>
              <div className="tile"><div className="muted small">Clicks</div><div className="tile-value">{r.totals.clicks.toLocaleString()}</div><div className="muted small">{r.totals.ctr !== null ? `CTR ${(r.totals.ctr * 100).toFixed(2)}%` : ''}</div></div>
              <div className="tile"><div className="muted small">Orders</div><div className="tile-value">{r.totals.conversions}</div></div>
              <div className="tile"><div className="muted small">CPA</div><div className="tile-value">{r.totals.cpaAed !== null ? money(r.totals.cpaAed) : 'n/a'}</div></div>
              <div className="tile"><div className="muted small">ROAS</div><div className="tile-value">{r.totals.roas !== null ? `${r.totals.roas}x` : 'n/a'}</div></div>
            </div>
            {r.campaigns.length === 0 ? <Empty>No campaign has run yet. Activate a campaign (simulated) to see numbers here.</Empty> : (
              <div className="table-wrap"><table>
                <thead><tr><th>Campaign</th><th>Status</th><th>Spend ({days}d)</th><th>Clicks</th><th>Orders</th><th>CPA</th><th>ROAS</th><th>Cap used</th></tr></thead>
                <tbody>{r.campaigns.map((c) => (
                  <tr key={c.id}>
                    <td><Link to={`/campaigns/${c.id}`}>{c.name}</Link><div className="muted small">{c.productName}</div></td>
                    <td><CampaignStatusBadge status={c.status} /></td>
                    <td>{money(c.spendAed)}</td><td>{c.clicks.toLocaleString()}</td><td>{c.conversions}</td>
                    <td>{c.cpaAed !== null ? money(c.cpaAed) : 'n/a'}</td><td>{c.roas !== null ? `${c.roas}x` : 'n/a'}</td>
                    <td><div className="bar" aria-label={`${c.capUsedPct}% of cap`}><div style={{ width: `${Math.min(100, c.capUsedPct)}%` }} /></div><span className="small">{c.capUsedPct}% of {money(c.totalBudgetCapAed)}</span></td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </>
        )}
      </Async>

      <div className="grid two">
        <Limits />
        <section className="card">
          <h2>Meta Ads connection</h2>
          <Async state={provider}>
            {(p) => (
              <>
                <p><span className="badge mode-mock">{p.demoMode ? 'DEMO MODE' : p.mode}</span> Provider: <strong>{p.provider}</strong></p>
                <p className="muted small">This build cannot publish to Meta or spend money, even if credentials are added. Real publishing needs a separate, reviewed release.</p>
                <h3>Needed before going live</h3>
                <ul className="small">{p.live.required.map((r) => <li key={r.env}><code>{r.env}</code>: {r.what} {p.live.missingCredentials.includes(r.env) ? <span className="neg">(missing)</span> : <span className="muted">(set)</span>}</li>)}</ul>
                <p className="muted small">Planner: {p.planner.label}.</p>
              </>
            )}
          </Async>
        </section>
      </div>
    </>
  );
}

function Limits() {
  const ws = useWs();
  const { can } = useAuth();
  const state = useAsync(() => api<MarketingSettings>(`${ws}/marketing/settings`), [ws]);
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ daily: '', total: '', active: '', alert: '' });
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setMsg(null);
    try {
      await api(`${ws}/marketing/settings`, { method: 'PATCH', body: { maxCampaignDailyAed: Number(f.daily), maxCampaignTotalAed: Number(f.total), maxActiveDailyAed: Number(f.active), alertThresholdPct: Number(f.alert) } });
      setEditing(false); setMsg({ kind: 'success', text: 'Spend limits updated.' }); state.reload();
    } catch (e2) { setMsg({ kind: 'error', text: errMessage(e2) }); }
  }

  return (
    <section className="card">
      <div className="row between"><h2>Spend limits</h2>
        {can('admin') && !editing && <button onClick={() => { const s = state.data; if (s) setF({ daily: String(s.maxCampaignDailyAed), total: String(s.maxCampaignTotalAed), active: String(s.maxActiveDailyAed), alert: String(s.alertThresholdPct) }); setEditing(true); setMsg(null); }}>Edit limits</button>}</div>
      <p className="muted small">The server refuses any campaign, edit or activation above these limits, whatever the screen shows.</p>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <Async state={state}>
        {(s) => !editing ? (
          <table className="kv"><tbody>
            <tr><td>Maximum daily budget per campaign</td><td>{money(s.maxCampaignDailyAed)}</td></tr>
            <tr><td>Maximum total cap per campaign</td><td>{money(s.maxCampaignTotalAed)}</td></tr>
            <tr><td>Maximum daily budget across active campaigns</td><td>{money(s.maxActiveDailyAed)}</td></tr>
            <tr><td>Budget alert at</td><td>{s.alertThresholdPct}% of a campaign's cap</td></tr>
          </tbody></table>
        ) : (
          <form className="form" onSubmit={save}>
            <label>Max daily budget per campaign (AED)<input type="number" min="1" step="any" value={f.daily} onChange={(e) => setF({ ...f, daily: e.target.value })} /></label>
            <label>Max total cap per campaign (AED)<input type="number" min="1" step="any" value={f.total} onChange={(e) => setF({ ...f, total: e.target.value })} /></label>
            <label>Max daily budget across active campaigns (AED)<input type="number" min="1" step="any" value={f.active} onChange={(e) => setF({ ...f, active: e.target.value })} /></label>
            <label>Budget alert at (% of cap)<input type="number" min="10" max="99" value={f.alert} onChange={(e) => setF({ ...f, alert: e.target.value })} /></label>
            <div className="row"><button className="primary">Save limits</button><button type="button" onClick={() => setEditing(false)}>Cancel</button></div>
          </form>
        )}
      </Async>
    </section>
  );
}
