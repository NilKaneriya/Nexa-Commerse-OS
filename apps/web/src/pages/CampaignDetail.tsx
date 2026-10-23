import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, errMessage, fmtDateTime, money, pct } from '../api';
import { useAuth, useWs } from '../auth';
import type { Approval, Audience, CampaignDetailResponse, CampaignMetricsResponse, Creative, HistoryEvent, Objective, Risk } from '../types';
import { Async, CampaignStatusBadge, Empty, fmtDate, Notice, SEVERITY_LABEL, SimulatedBadge, useAsync } from '../ui';
import { useConfirm } from '../components/Dialog';

const CTAS = [['SHOP_NOW', 'Shop now'], ['LEARN_MORE', 'Learn more'], ['MESSAGE_US', 'Message us'], ['SIGN_UP', 'Sign up']] as const;
const OBJECTIVES: [Objective, string][] = [['sales', 'Sales'], ['leads', 'Leads'], ['traffic', 'Website traffic'], ['awareness', 'Awareness']];

const AUDIT_LABEL: Record<string, string> = {
  'campaign.created': 'Created', 'campaign.updated': 'Edited', 'campaign.submitted': 'Submitted for approval', 'campaign.approved': 'Approved', 'campaign.rejected': 'Rejected',
  'campaign.activated': 'Activated (simulated)', 'campaign.paused': 'Paused', 'campaign.resumed': 'Resumed', 'campaign.completed': 'Completed', 'campaign.auto_paused': 'Paused automatically (cap reached)',
  'campaign.approval_invalidated': 'Approval withdrawn', 'campaign.budget_rejected': 'Budget refused', 'campaign.unauthorized_attempt': 'Blocked: not authorised', 'campaign.activation_refused': 'Activation refused',
  'campaign.activation_failed': 'Provider refused activation', 'creative.created': 'Creative added', 'creative.updated': 'Creative edited', 'creative.archived': 'Creative archived',
  'creative.restored': 'Creative restored', 'adset.created': 'Ad set added', 'adset.updated': 'Ad set edited',
};

/** Shows what the server said was wrong, including per-creative claim problems and the list of what is not ready. */
function ErrorBox({ error }: { error: unknown }) {
  const body = error instanceof ApiError ? (error.body as { details?: { problems?: string[]; creatives?: { name: string; issues: { message: string; match: string }[] }[]; risks?: Risk[] } } | undefined) : undefined;
  const d = body?.details;
  return (
    <Notice kind="error">
      {errMessage(error)}
      {d?.problems && d.problems.length > 0 && <ul>{d.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {d?.creatives && d.creatives.length > 0 && <ul>{d.creatives.map((c) => <li key={c.name}><strong>{c.name}:</strong> {c.issues.map((i) => `"${i.match}" - ${i.message}`).join(' ')}</li>)}</ul>}
      {d?.risks && d.risks.length > 0 && <ul>{d.risks.map((r) => <li key={r.code}>{r.message}</li>)}</ul>}
    </Notice>
  );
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
  return { act, busy, flash, clear: () => setMsg(null) };
}

export function CampaignDetailPage() {
  const { id = '' } = useParams();
  const ws = useWs();
  const state = useAsync(() => api<CampaignDetailResponse>(`${ws}/campaigns/${id}`), [ws, id]);
  const metrics = useAsync(() => api<CampaignMetricsResponse>(`${ws}/campaigns/${id}/metrics?days=30`), [ws, id]);
  const history = useAsync(() => api<{ events: HistoryEvent[] }>(`${ws}/campaigns/${id}/history`), [ws, id]);
  const audiences = useAsync(() => api<{ audiences: Audience[] }>(`${ws}/audiences`), [ws]);
  const reload = () => { state.reload(); metrics.reload(); history.reload(); };

  return (
    <Async state={state}>
      {(d) => {
        const c = d.campaign;
        const locked = c.status === 'active' || c.status === 'completed';
        return (
          <>
            <p><Link to="/campaigns">← Campaigns</Link></p>
            <div className="row wrap"><h1>{c.name}</h1><CampaignStatusBadge status={c.status} /><span className="badge">Version {c.version}</span>{c.demoMode && <span className="badge mode-mock">DEMO MODE</span>}</div>
            <p className="muted">{c.objective} campaign for <Link to={`/products/${c.productId}`}>{d.product.name}</Link> · {c.startDate} to {c.endDate}{c.createdByName ? ` · created by ${c.createdByName}` : ''}</p>
            {c.demoMode && <div className="notice warn demo-banner"><strong>Simulated.</strong> Activating this campaign does not publish anything to Meta and spends no money. {c.externalId ? `Demo id: ${c.externalId}.` : ''}</div>}

            <Actions d={d} onChange={reload} />

            <div className="grid two">
              <div className="stack">
                <SummaryCard d={d} />
                <BudgetCard d={d} locked={locked} onChange={reload} />
              </div>
              <div className="stack">
                <PerformanceCard d={d} metrics={metrics} />
                <ApprovalsCard approvals={d.approvals} />
              </div>
            </div>
            <AdSetsCard d={d} audiences={audiences.data?.audiences ?? []} locked={locked} onChange={reload} />
            <CreativesCard d={d} locked={locked} onChange={reload} />
            <section className="card">
              <h2>Status history</h2>
              <ul className="list">{d.statusHistory.map((e) => (
                <li key={e.id}><span><CampaignStatusBadge status={e.to} /> <span className="muted small">{e.reason}</span></span><span className="muted small">{e.actor} · {fmtDateTime(e.at)} · v{e.version}</span></li>
              ))}</ul>
              <h3>Audit trail</h3>
              <Async state={history}>
                {({ events }) => events.length === 0 ? <Empty>No events.</Empty> : (
                  <ul className="list">{events.map((e) => (
                    <li key={e.id}><span><strong>{AUDIT_LABEL[e.action] ?? e.action}</strong>{e.metadata && 'reason' in e.metadata && e.metadata.reason ? <span className="muted small"> {String(e.metadata.reason)}</span> : null}</span><span className="muted small">{e.actor} · {fmtDateTime(e.createdAt)}</span></li>
                  ))}</ul>
                )}
              </Async>
            </section>
          </>
        );
      }}
    </Async>
  );
}

// ---- lifecycle actions ------------------------------------------------------------------------------------------------------

function Actions({ d, onChange }: { d: CampaignDetailResponse; onChange: () => void }) {
  const { can } = useAuth();
  const { act, busy, flash } = useAct(onChange);
  const confirm = useConfirm();
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  const c = d.campaign;
  const id = c.id;
  const high = d.risks.filter((r) => r.severity === 'high');
  const approver = can('admin');
  if (!can('write') && c.status !== 'pending_approval') return null;

  return (
    <section className="card actions-card">
      <h2>What happens next</h2>
      {flash}
      {c.status === 'draft' && (
        <>
          <p className="muted">A draft is not seen by anyone and cannot spend. Review the creatives and budget, then submit it for approval.</p>
          {can('write') && <button className="primary" disabled={busy} onClick={() => act('POST', `/campaigns/${id}/submit`, undefined, 'Submitted for approval.')}>Submit for approval</button>}
        </>
      )}
      {c.status === 'pending_approval' && (
        approver ? (
          <div className="form">
            <p>Waiting for your decision. The approval will record your name, the time, the budget ({money(c.dailyBudgetAed)} per day, cap {money(c.totalBudgetCapAed)}) and version {c.version}. Any later change to budget, dates, product, audience or creatives withdraws it.</p>
            {high.length > 0 && (
              <div className="notice error" role="alert">
                <strong>High-severity risks:</strong>
                <ul>{high.map((r) => <li key={r.code}>{r.message}</li>)}</ul>
                <label className="inline-label"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I have read these risks and accept them</label>
              </div>
            )}
            <label>Note (optional)<input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></label>
            <div className="row wrap">
              <button className="primary" disabled={busy || (high.length > 0 && !ack)} onClick={() => act('POST', `/campaigns/${id}/approve`, { note: note || undefined, acknowledgeRisks: ack }, 'Approved. It can now be activated.')}>Approve campaign</button>
            </div>
            <label>Reason for rejecting<input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="Why is it being sent back?" /></label>
            <button disabled={busy || reason.trim().length < 3} onClick={async () => { if (await act('POST', `/campaigns/${id}/reject`, { reason }, 'Rejected and returned to draft.')) setReason(''); }}>Reject and return to draft</button>
          </div>
        ) : <p className="muted">Submitted. Waiting for an admin or owner to approve. You cannot approve spending with your role.</p>
      )}
      {c.status === 'approved' && (
        approver ? (
          <>
            <p>Approved. Activating is a separate, explicit step and can only be done once per approval.</p>
            <button className="primary" disabled={busy} onClick={async () => { if (await confirm({ title: 'Activate this campaign?', message: 'This is DEMO mode: nothing is published to Meta and no money is spent.', confirmLabel: 'Yes, activate' })) void act('POST', `/campaigns/${id}/activate`, undefined, 'Activated (simulated). Nothing was published.'); }}>Activate (simulated)</button>
          </>
        ) : <p className="muted">Approved. An admin or owner must activate it.</p>
      )}
      {c.status === 'active' && (
        <div className="row wrap">
          {can('write') && <button disabled={busy} onClick={() => act('POST', `/campaigns/${id}/pause`, {}, 'Paused.')}>Pause</button>}
          {approver && <button disabled={busy} onClick={async () => { if (await confirm({ title: 'Complete this campaign?', message: 'This cannot be undone.', confirmLabel: 'Yes, complete', tone: 'danger' })) void act('POST', `/campaigns/${id}/complete`, undefined, 'Completed.'); }}>Complete campaign</button>}
          <span className="muted small">Budgets, dates, audience and creatives are locked while a campaign is active. Pause it to change them.</span>
        </div>
      )}
      {c.status === 'paused' && (
        <div className="row wrap">
          {approver ? <button className="primary" disabled={busy} onClick={() => act('POST', `/campaigns/${id}/resume`, undefined, 'Resumed.')}>Resume</button> : <span className="muted">An admin or owner can resume this campaign.</span>}
          {approver && <button disabled={busy} onClick={async () => { if (await confirm({ title: 'Complete this campaign?', message: 'This cannot be undone.', confirmLabel: 'Complete campaign', tone: 'danger' })) void act('POST', `/campaigns/${id}/complete`, undefined, 'Completed.'); }}>Complete campaign</button>}
        </div>
      )}
      {c.status === 'completed' && <p className="muted">This campaign is completed and cannot be changed.</p>}
    </section>
  );
}

// ---- summary ---------------------------------------------------------------------------------------------------------------------

function SummaryCard({ d }: { d: CampaignDetailResponse }) {
  const e = d.economics;
  return (
    <section className="card">
      <h2>Product and risk</h2>
      <table className="kv"><tbody>
        <tr><td>Selling price now (incl. VAT), from the catalogue</td><td>{money(d.product.priceAed)}</td></tr>
        {e ? <>
          <tr><td>Break-even CPA, from product economics</td><td>{money(e.breakEvenCpaAed)}</td></tr>
          <tr><td>Estimated CPA (assumption)</td><td>{money(e.estimatedCpaAed)}</td></tr>
          <tr><td>Gross margin</td><td>{pct(e.grossMarginPct)}</td></tr>
        </> : <tr><td colSpan={2} className="muted">No supplier quote: margin and break-even CPA are unknown.</td></tr>}
      </tbody></table>
      {d.risks.length === 0 ? <p className="muted small">No risk warnings.</p> : (
        <ul className="risks">{d.risks.map((r) => <li key={r.code} className={`risk ${r.severity}`}><strong>{SEVERITY_LABEL[r.severity]}:</strong> {r.message}</li>)}</ul>
      )}
    </section>
  );
}

function BudgetCard({ d, locked, onChange }: { d: CampaignDetailResponse; locked: boolean; onChange: () => void }) {
  const { can } = useAuth();
  const c = d.campaign;
  const { act, busy, flash } = useAct(onChange);
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ name: c.name, description: c.description ?? '', objective: c.objective, daily: String(c.dailyBudgetAed), cap: String(c.totalBudgetCapAed), start: c.startDate, end: c.endDate });

  async function save(e: FormEvent) {
    e.preventDefault();
    const patch: Record<string, unknown> = {};
    if (f.name !== c.name) patch.name = f.name;
    if (f.description !== (c.description ?? '')) patch.description = f.description || null;
    if (f.objective !== c.objective) patch.objective = f.objective;
    if (Number(f.daily) !== c.dailyBudgetAed) patch.dailyBudgetAed = Number(f.daily);
    if (Number(f.cap) !== c.totalBudgetCapAed) patch.totalBudgetCapAed = Number(f.cap);
    if (f.start !== c.startDate) patch.startDate = f.start;
    if (f.end !== c.endDate) patch.endDate = f.end;
    if (Object.keys(patch).length === 0) { setEditing(false); return; }
    if (await act('PATCH', `/campaigns/${c.id}`, patch, 'Campaign updated.')) setEditing(false);
  }

  return (
    <section className="card">
      <div className="row between"><h2>Budget and dates</h2>{can('write') && !editing && c.status !== 'completed' && <button onClick={() => setEditing(true)}>Edit campaign</button>}</div>
      {flash}
      {!editing ? (
        <table className="kv"><tbody>
          <tr><td>Daily budget</td><td>{money(c.dailyBudgetAed)}</td></tr>
          <tr><td>Total spend cap</td><td>{money(c.totalBudgetCapAed)}</td></tr>
          <tr><td>Dates</td><td>{c.startDate} to {c.endDate}</td></tr>
          <tr><td>Simulated spend so far</td><td>{money(d.simulated.spentAed)} ({d.simulated.capUsedPct}% of cap) <SimulatedBadge /></td></tr>
        </tbody></table>
      ) : (
        <form className="form" onSubmit={save}>
          {locked && <Notice kind="info">Active campaigns are locked. Only the name and description can change. Pause the campaign to change anything else.</Notice>}
          {!locked && <p className="muted small">Changing the objective, budget, cap or dates withdraws any approval, bumps the version and returns the campaign to draft.</p>}
          <label>Name<input required value={f.name} maxLength={160} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>Description<input value={f.description} maxLength={1000} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          <label>Objective<select value={f.objective} disabled={locked} onChange={(e) => setF({ ...f, objective: e.target.value as Objective })}>{OBJECTIVES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label>Daily budget (AED)<input type="number" step="any" min="1" disabled={locked} value={f.daily} onChange={(e) => setF({ ...f, daily: e.target.value })} /></label>
          <label>Total spend cap (AED)<input type="number" step="any" min="1" disabled={locked} value={f.cap} onChange={(e) => setF({ ...f, cap: e.target.value })} /></label>
          <label>Start date<input type="date" disabled={locked} value={f.start} onChange={(e) => setF({ ...f, start: e.target.value })} /></label>
          <label>End date<input type="date" disabled={locked} value={f.end} onChange={(e) => setF({ ...f, end: e.target.value })} /></label>
          <div className="row"><button className="primary" disabled={busy}>Save changes</button><button type="button" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}
    </section>
  );
}

// ---- ad sets, audiences --------------------------------------------------------------------------------------------------------------

function AdSetsCard({ d, audiences, locked, onChange }: { d: CampaignDetailResponse; audiences: Audience[]; locked: boolean; onChange: () => void }) {
  const { can } = useAuth();
  const { act, busy, flash } = useAct(onChange);
  const [editing, setEditing] = useState<string | null>(null);
  const [aud, setAud] = useState('');
  const [budget, setBudget] = useState('');
  const [adding, setAdding] = useState(false);
  const [nf, setNf] = useState({ name: '', aud: '', budget: '' });
  const editable = can('write') && !locked;

  return (
    <section className="card">
      <div className="row between"><h2>Ad sets and audiences</h2>{editable && !adding && <button onClick={() => setAdding(true)}>Add ad set</button>}</div>
      {flash}
      <div className="table-wrap"><table>
        <thead><tr><th>Ad set</th><th>Audience</th><th>Daily budget</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{d.adSets.map((s) => editing === s.id ? (
          <tr key={s.id}>
            <td>{s.name}</td>
            <td><select aria-label="Audience" value={aud} onChange={(e) => setAud(e.target.value)}><option value="">No audience</option>{audiences.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></td>
            <td><input aria-label="Ad set daily budget" type="number" min="1" step="any" value={budget} onChange={(e) => setBudget(e.target.value)} /></td>
            <td className="actions">
              <button className="primary" disabled={busy} onClick={async () => { if (await act('PATCH', `/ad-sets/${s.id}`, { audienceId: aud || null, dailyBudgetAed: Number(budget) }, 'Ad set updated.')) setEditing(null); }}>Save ad set</button>
              <button onClick={() => setEditing(null)}>Cancel</button>
            </td>
          </tr>
        ) : (
          <tr key={s.id}>
            <td>{s.name}</td><td>{s.audienceName ?? <span className="neg">No audience</span>}</td><td>{money(s.dailyBudgetAed)}</td>
            <td className="actions">{editable && <button onClick={() => { setEditing(s.id); setAud(s.audienceId ?? ''); setBudget(String(s.dailyBudgetAed)); }}>Edit ad set</button>}</td>
          </tr>
        ))}</tbody>
      </table></div>
      {locked && <p className="muted small">Locked while the campaign is {d.campaign.status}.</p>}
      {adding && (
        <form className="form inline" onSubmit={async (e) => { e.preventDefault(); if (await act('POST', `/campaigns/${d.campaign.id}/ad-sets`, { name: nf.name, audienceId: nf.aud || null, dailyBudgetAed: Number(nf.budget) }, 'Ad set added.')) { setAdding(false); setNf({ name: '', aud: '', budget: '' }); } }}>
          <label>Name<input required value={nf.name} maxLength={120} onChange={(e) => setNf({ ...nf, name: e.target.value })} /></label>
          <label>Audience<select value={nf.aud} onChange={(e) => setNf({ ...nf, aud: e.target.value })}><option value="">No audience</option>{audiences.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label>Daily budget (AED)<input required type="number" min="1" step="any" value={nf.budget} onChange={(e) => setNf({ ...nf, budget: e.target.value })} /></label>
          <div className="row"><button className="primary" disabled={busy}>Add</button><button type="button" onClick={() => setAdding(false)}>Cancel</button></div>
        </form>
      )}
    </section>
  );
}

// ---- creatives --------------------------------------------------------------------------------------------------------------------------

function CreativesCard({ d, locked, onChange }: { d: CampaignDetailResponse; locked: boolean; onChange: () => void }) {
  const { can } = useAuth();
  const { act, busy, flash } = useAct(onChange);
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const editable = can('write') && !locked;
  return (
    <section className="card">
      <div className="row between"><h2>Creatives</h2>{editable && !adding && <button onClick={() => setAdding(true)}>Add creative</button>}</div>
      <p className="muted small">Copy may only state what the catalogue supports. Wrong prices, discounts, delivery or guarantee claims, superlatives, stock or health claims block submission.</p>
      {flash}
      {d.creatives.length === 0 && <Empty>No creatives yet.</Empty>}
      {d.creatives.map((cr) => editing === cr.id ? (
        <CreativeForm key={cr.id} initial={cr} busy={busy} submitLabel="Save creative"
          onCancel={() => setEditing(null)}
          onSubmit={async (v) => { if (await act('PATCH', `/creatives/${cr.id}`, v, 'Creative updated.')) setEditing(null); }} />
      ) : (
        <div key={cr.id} className={`variant ${cr.status === 'archived' ? 'archived-row' : ''}`}>
          <div className="row between wrap"><strong>{cr.name}</strong>{cr.status === 'archived' && <span className="badge">archived</span>}</div>
          <div className="ad-preview"><div className="headline">{cr.headline}</div><div>{cr.primaryText}</div><div className="muted small">Button: {CTAS.find(([v]) => v === cr.callToAction)?.[1]}</div></div>
          {cr.brief && <div className="muted small">Brief: {cr.brief}</div>}
          {cr.status === 'active' && cr.claimIssues.map((i) => (
            <div key={`${i.code}${i.match}`} className={`risk ${i.severity === 'block' ? 'high' : 'medium'} small`}>{i.severity === 'block' ? 'Blocks approval' : 'Warning'}: "{i.match}". {i.message}</div>
          ))}
          {cr.status === 'active' && cr.claimsOk && cr.claimIssues.length === 0 && <div className="muted small">Claim check: every price and claim is supported by the catalogue.</div>}
          {editable && (
            <div className="row wrap">
              {cr.status === 'active' && <button onClick={() => setEditing(cr.id)}>Edit creative</button>}
              {cr.status === 'active'
                ? <button disabled={busy} onClick={() => act('POST', `/creatives/${cr.id}/archive`, undefined, 'Creative archived.')}>Archive creative</button>
                : <button disabled={busy} onClick={() => act('POST', `/creatives/${cr.id}/restore`, undefined, 'Creative restored.')}>Restore creative</button>}
            </div>
          )}
        </div>
      ))}
      {locked && <p className="muted small">Locked while the campaign is {d.campaign.status}.</p>}
      {adding && <CreativeForm busy={busy} submitLabel="Add creative" onCancel={() => setAdding(false)} onSubmit={async (v) => { if (await act('POST', `/campaigns/${d.campaign.id}/creatives`, v, 'Creative added.')) setAdding(false); }} />}
    </section>
  );
}

function CreativeForm({ initial, busy, submitLabel, onSubmit, onCancel }: {
  initial?: Creative; busy: boolean; submitLabel: string; onSubmit: (v: Record<string, unknown>) => void; onCancel: () => void;
}) {
  const [f, setF] = useState({ name: initial?.name ?? '', headline: initial?.headline ?? '', primaryText: initial?.primaryText ?? '', cta: initial?.callToAction ?? 'SHOP_NOW', brief: initial?.brief ?? '' });
  return (
    <form className="form variant" onSubmit={(e) => { e.preventDefault(); onSubmit({ name: f.name, headline: f.headline, primaryText: f.primaryText, callToAction: f.cta, brief: f.brief || null }); }}>
      <label>Creative name<input required value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <label>Headline ({f.headline.length}/40)<input required value={f.headline} maxLength={40} onChange={(e) => setF({ ...f, headline: e.target.value })} /></label>
      <label>Primary text<textarea required rows={3} value={f.primaryText} maxLength={500} onChange={(e) => setF({ ...f, primaryText: e.target.value })} /></label>
      <label>Button<select value={f.cta} onChange={(e) => setF({ ...f, cta: e.target.value })}>{CTAS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
      <label>Creative brief (internal)<input value={f.brief} maxLength={1500} onChange={(e) => setF({ ...f, brief: e.target.value })} /></label>
      <div className="row"><button className="primary" disabled={busy}>{submitLabel}</button><button type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

// ---- approvals, performance ----------------------------------------------------------------------------------------------------------------

const DECISION_LABEL: Record<Approval['decision'], string> = { pending: 'Waiting', approved: 'Approved', rejected: 'Rejected', invalidated: 'Withdrawn', consumed: 'Used to activate' };

function ApprovalsCard({ approvals }: { approvals: Approval[] }) {
  return (
    <section className="card">
      <h2>Approvals</h2>
      {approvals.length === 0 ? <Empty>No approval has been requested yet.</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Version</th><th>Requested</th><th>Decision</th><th>Approved budget</th></tr></thead>
          <tbody>{approvals.map((a) => (
            <tr key={a.id}>
              <td>v{a.campaignVersion}</td>
              <td>{a.requestedBy}<div className="muted small">{fmtDate(a.requestedAt)}</div></td>
              <td><span className={`badge appr-${a.decision}`}>{DECISION_LABEL[a.decision]}</span>{a.decidedBy && <div className="muted small">{a.decidedBy} · {a.decidedAt ? fmtDate(a.decidedAt) : ''}</div>}
                {a.note && <div className="small">{a.note}</div>}{a.invalidatedReason && <div className="small neg">{a.invalidatedReason}</div>}{a.acknowledgedRisks && <div className="muted small">Risks acknowledged</div>}</td>
              <td>{a.approvedDailyAed !== null ? `${money(a.approvedDailyAed)} / day, cap ${money(a.approvedCapAed)}` : <span className="muted">{money(a.requestedDailyAed)} / day requested</span>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}

function PerformanceCard({ d, metrics }: { d: CampaignDetailResponse; metrics: ReturnType<typeof useAsync<CampaignMetricsResponse>> }) {
  return (
    <section className="card">
      <div className="row between"><h2>Performance</h2><SimulatedBadge /></div>
      <div className="notice warn small">SIMULATED. Generated for demonstration. Not Meta account data. No money was spent.</div>
      <Async state={metrics}>
        {(m) => m.rows.length === 0 ? <Empty>No simulated data yet. It starts once the campaign is active (an hourly n8n job fills it in).</Empty> : (
          <>
            <div className="tiles">
              <Tile label="Spend" value={money(m.totals.spendAed)} sub={`${d.simulated.capUsedPct}% of cap`} /><Tile label="Impressions" value={m.totals.impressions.toLocaleString()} />
              <Tile label="Clicks" value={m.totals.clicks.toLocaleString()} sub={m.totals.ctr !== null ? `CTR ${(m.totals.ctr * 100).toFixed(2)}%` : undefined} /><Tile label="Orders" value={String(m.totals.conversions)} />
              <Tile label="CPA" value={m.totals.cpaAed !== null ? money(m.totals.cpaAed) : 'n/a'} sub={d.economics ? `break-even ${money(d.economics.breakEvenCpaAed)}` : undefined} /><Tile label="ROAS" value={m.totals.roas !== null ? `${m.totals.roas}x` : 'n/a'} />
            </div>
            <div className="table-wrap"><table>
              <thead><tr><th>Date</th><th>Spend</th><th>Impr.</th><th>Clicks</th><th>Orders</th><th>Source</th></tr></thead>
              <tbody>{m.rows.slice(0, 14).map((r) => <tr key={r.date}><td>{r.date}</td><td>{money(r.spendAed)}</td><td>{r.impressions.toLocaleString()}</td><td>{r.clicks}</td><td>{r.conversions}</td><td><SimulatedBadge /></td></tr>)}</tbody>
            </table></div>
          </>
        )}
      </Async>
    </section>
  );
}

const Tile = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
  <div className="tile"><div className="muted small">{label}</div><div className="tile-value">{value}</div>{sub && <div className="muted small">{sub}</div>}</div>
);
