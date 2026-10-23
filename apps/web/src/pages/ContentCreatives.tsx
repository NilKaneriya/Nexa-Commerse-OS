import { Link } from 'react-router-dom';
import { api } from '../api';
import { useWs } from '../auth';
import { EmptyState } from '../components/Feedback';
import { PageHeader, SourceTag, StatusPill } from '../components/Primitives';
import type { Campaign, CampaignDetailResponse, Creative } from '../types';
import { Async, CampaignStatusBadge, useAsync } from '../ui';

interface Row { creative: Creative; campaign: Campaign }

/** Every ad creative across campaigns. Editing happens on the campaign page, where changes also reset approvals. */
export function ContentCreatives() {
  const ws = useWs();
  const state = useAsync(async () => {
    const { campaigns } = await api<{ campaigns: Campaign[] }>(`${ws}/campaigns`);
    const details = await Promise.all(campaigns.slice(0, 40).map((c) => api<CampaignDetailResponse>(`${ws}/campaigns/${c.id}`).then((d) => ({ c, d }), () => null)));
    const rows: Row[] = [];
    for (const item of details) if (item) for (const creative of item.d.creatives) if (creative.status === 'active') rows.push({ creative, campaign: item.c });
    return { rows, campaigns: campaigns.length };
  }, [ws]);

  return (
    <>
      <PageHeader
        title="Content & Creatives"
        description="Ad copy and creative briefs from your campaigns. All copy is editable before it can be approved, and nothing here has been published unless a platform confirms it."
        actions={<Link className="button primary-link" to="/campaigns/plan">Plan a campaign</Link>}
      />
      <Async state={state}>
        {({ rows, campaigns }) => rows.length === 0 ? (
          <div className="card"><EmptyState icon="edit" title={campaigns === 0 ? 'No content yet' : 'No active creatives'} action={<Link className="button primary-link" to="/campaigns/plan">Plan a campaign</Link>}>
            The campaign planner proposes ad copy that quotes your real catalogue price and checks every claim. Copy you create appears here.
          </EmptyState></div>
        ) : (
          <div className="grid-3">
            {rows.map(({ creative: c, campaign }) => (
              <article className="card" key={c.id}>
                <div className="row between wrap"><strong>{c.name}</strong><CampaignStatusBadge status={campaign.status} /></div>
                <div className="ad-preview" style={{ margin: '.75rem 0' }}>
                  <div className="headline">{c.headline}</div>
                  <div>{c.primaryText}</div>
                  <div className="muted small" style={{ marginTop: '.4rem' }}>Button: {c.callToAction.replace(/_/g, ' ').toLowerCase()}</div>
                </div>
                <div className="row wrap" style={{ gap: '.4rem' }}>
                  {c.claimsOk ? <StatusPill tone="ok">Claims supported</StatusPill> : <StatusPill tone="danger">Blocks approval</StatusPill>}
                  <StatusPill tone="muted">Not published</StatusPill>
                  {campaign.demoMode && <SourceTag kind="simulated" label="Simulated campaign" />}
                </div>
                {!c.claimsOk && <ul className="small neg" style={{ margin: '.5rem 0 0', paddingLeft: '1.1rem' }}>{c.claimIssues.filter((i) => i.severity === 'block').map((i) => <li key={`${i.code}-${i.match}`}>"{i.match}": {i.message}</li>)}</ul>}
                <p className="muted small" style={{ marginBottom: 0 }}>{campaign.name} · {campaign.productName}<br /><Link to={`/campaigns/${campaign.id}`}>Open to edit</Link></p>
              </article>
            ))}
          </div>
        )}
      </Async>
    </>
  );
}
