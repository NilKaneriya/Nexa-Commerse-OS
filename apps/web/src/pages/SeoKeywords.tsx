import { Link } from 'react-router-dom';
import { EmptyState } from '../components/Feedback';
import { PageHeader, StatusPill } from '../components/Primitives';

/** There is no keyword data source in this version, so this page says so plainly instead of showing invented volumes. */
export function SeoKeywords() {
  return (
    <>
      <PageHeader title="SEO & Keywords" description="Keyword groups, target regions and product-page recommendations." meta={<StatusPill tone="muted">No data source connected</StatusPill>} />
      <div className="card">
        <EmptyState icon="search" title="Keyword data is not available yet">
          Search volumes, keyword groups and page recommendations need a keyword data provider, and none is connected to this workspace. Nexa will not invent keyword numbers, so this page stays empty until a source exists.
        </EmptyState>
      </div>
      <div className="grid-3" style={{ marginTop: '1rem' }}>
        <section className="card">
          <h2>What is needed</h2>
          <ul className="small" style={{ paddingLeft: '1.1rem' }}>
            <li>A keyword research provider (for example a search-data API) with credentials added by an administrator.</li>
            <li>Your search console or analytics account, to compare keywords with the traffic your pages really receive.</li>
            <li>A target region and language, so volumes are read for the UAE market.</li>
          </ul>
          <p className="muted small" style={{ marginBottom: 0 }}>See the credentials listed under <Link to="/integrations">Integrations</Link>.</p>
        </section>
        <section className="card">
          <h2>What you can do today</h2>
          <ul className="small" style={{ paddingLeft: '1.1rem' }}>
            <li><Link to="/campaigns/plan">Plan a campaign</Link>: ad copy is written from your real catalogue and checked for unsupported claims.</li>
            <li><Link to="/marketing/content">Review and edit your ad copy</Link> before approval.</li>
            <li><Link to="/products">Record demand and competition evidence</Link> on each product so research is traceable.</li>
          </ul>
        </section>
      </div>
    </>
  );
}
