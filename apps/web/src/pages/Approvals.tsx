import { Link } from 'react-router-dom';
import { api, fmtDateTime, money } from '../api';
import { useWs } from '../auth';
import { EmptyState } from '../components/Feedback';
import { PageHeader, SourceTag, StatusPill } from '../components/Primitives';
import type { Campaign, CampaignDetailResponse } from '../types';
import { Async, SimulatedBadge, useAsync } from '../ui';

interface QueueItem { campaign: Campaign; detail: CampaignDetailResponse | null }

/** Everything waiting for a decision: campaigns pending approval, and approved campaigns that have not been activated. */
export function Approvals() {
  const ws = useWs();
  const state = useAsync(async () => {
    const [pending, approved] = await Promise.all([
      api<{ campaigns: Campaign[] }>(`${ws}/campaigns?status=pending_approval`),
      api<{ campaigns: Campaign[] }>(`${ws}/campaigns?status=approved`),
    ]);
    const load = (c: Campaign): Promise<QueueItem> => api<CampaignDetailResponse>(`${ws}/campaigns/${c.id}`).then((detail) => ({ campaign: c, detail }), () => ({ campaign: c, detail: null }));
    return { pending: await Promise.all(pending.campaigns.map(load)), approved: await Promise.all(approved.campaigns.map(load)) };
  }, [ws]);

  return (
    <>
      <PageHeader title="Approvals" description="Decisions waiting for you. Nothing spends money or goes live until a person with the right role approves it." />
      <div className="notice warn demo-banner"><strong>DEMO MODE.</strong> Approving and activating are simulated: nothing is published to Meta and no money is spent. <SimulatedBadge /></div>
      <Async state={state}>
        {({ pending, approved }) => (
          <div className="stack-lg">
            <section className="card panel-flush">
              <div className="section-title"><h2>Campaigns waiting for approval ({pending.length})</h2></div>
              {pending.length === 0
                ? <EmptyState icon="check" title="No campaigns are waiting for approval">When someone submits a campaign it appears here with its budget, risks and copy checks.</EmptyState>
                : <Queue items={pending} cta="Review and decide" />}
            </section>
            <section className="card panel-flush">
              <div className="section-title"><h2>Approved, not yet activated ({approved.length})</h2></div>
              {approved.length === 0
                ? <EmptyState icon="check" title="Nothing is waiting to be activated" />
                : <Queue items={approved} cta="Open to activate" />}
            </section>
            <p className="muted small">Ad copy that states an unsupported price, discount or claim cannot be submitted. Reply drafts written for customers are approved in the <Link to="/inbox">Inbox</Link>. Social posts and SEO content have no approval queue yet because those integrations are not connected.</p>
          </div>
        )}
      </Async>
    </>
  );
}

function Queue({ items, cta }: { items: QueueItem[]; cta: string }) {
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>Campaign</th><th>Budget</th><th>Submitted</th><th>Risks</th><th>Copy check</th><th /></tr></thead>
        <tbody>
          {items.map(({ campaign: c, detail }) => {
            const open = detail?.approvals.find((a) => a.decision === 'pending' || a.decision === 'approved');
            const high = detail?.risks.filter((r) => r.severity === 'high').length ?? 0;
            const blocked = detail?.creatives.filter((x) => x.status === 'active' && !x.claimsOk).length ?? 0;
            return (
              <tr key={c.id}>
                <td><Link to={`/campaigns/${c.id}`}>{c.name}</Link><div className="muted small">{c.productName} · version {c.version}</div></td>
                <td>{money(c.dailyBudgetAed)} / day<div className="muted small">cap {money(c.totalBudgetCapAed)}</div></td>
                <td className="small">{open ? <>{open.requestedBy ?? 'Someone'}<br />{fmtDateTime(open.requestedAt)}</> : <span className="muted">unknown</span>}</td>
                <td>{detail ? (high > 0 ? <StatusPill tone="danger">{high} high risk</StatusPill> : detail.risks.length > 0 ? <StatusPill tone="warn">{detail.risks.length} warning(s)</StatusPill> : <StatusPill tone="ok">No risks flagged</StatusPill>) : <SourceTag kind="unverified" label="Not loaded" />}</td>
                <td>{detail ? (blocked > 0 ? <StatusPill tone="danger">{blocked} creative(s) blocked</StatusPill> : <StatusPill tone="ok">Supported by catalogue</StatusPill>) : '–'}</td>
                <td className="actions"><Link className="button primary-link" to={`/campaigns/${c.id}`}>{cta}</Link></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
