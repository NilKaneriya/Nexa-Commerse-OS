import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, money } from '../api';
import { useWs } from '../auth';
import { EmptyState } from '../components/Feedback';
import { BarChart, Kpi, PageHeader, SectionTitle, SourceTag } from '../components/Primitives';
import type { SalesReport as Report } from '../types';
import { Async, useAsync } from '../ui';

export function SalesReport() {
  const ws = useWs();
  const [days, setDays] = useState(30);
  const state = useAsync(() => api<Report>(`${ws}/sales/report?days=${days}`), [ws, days]);
  return (
    <>
      <PageHeader
        title="Sales report"
        description="Orders and revenue recorded in this workspace. Real orders and demo or test orders are always shown separately."
        actions={<label className="inline-label">Period<select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option></select></label>}
      />
      <Async state={state}>
        {(r) => {
          const hasData = r.totals.orders + r.totals.demoOrders > 0;
          return (
            <div className="stack-lg">
              <div className="kpi-grid" style={{ marginBottom: 0 }}>
                <Kpi label="Real orders" tag={<SourceTag kind="real" />} value={r.totals.orders} hint={`${r.totals.deliveredOrders} delivered, ${r.totals.cancelledOrders} cancelled`} />
                <Kpi label="Real revenue" tag={<SourceTag kind="real" />} value={money(r.totals.revenueAed)} hint="Booked at order value, incl. VAT" />
                <Kpi label="Average order" value={r.totals.averageOrderAed === null ? 'n/a' : money(r.totals.averageOrderAed)} hint={r.totals.orders ? 'Real orders only' : 'No real orders yet'} />
                <Kpi label="Demo / test orders" tag={<SourceTag kind="demo" />} value={r.totals.demoOrders} hint={`${money(r.totals.demoRevenueAed)} (excluded from real figures)`} />
              </div>
              <section className="card">
                <SectionTitle title="Revenue by day" />
                {!hasData ? <EmptyState icon="chart" title="No orders in this period">Orders appear here as soon as they are recorded. Nothing is estimated or filled in.</EmptyState> : (
                  <>
                    <BarChart ariaLabel={`Revenue per day, ${r.from} to ${r.to}`} format={(n) => `${n}`} data={r.series.map((d) => ({ label: d.date, value: d.revenueAed, demo: d.demoRevenueAed }))} />
                    <div className="legend"><span><i style={{ background: 'var(--accent)' }} />Real revenue (AED)</span><span><i style={{ background: '#b9a9ff' }} />Demo / test revenue (AED)</span></div>
                  </>
                )}
              </section>
              <div className="two-col">
                <section className="card panel-flush">
                  <SectionTitle title="Top products (real orders)" />
                  {r.byProduct.length === 0 ? <EmptyState icon="box" title="No real product sales yet" /> : (
                    <div className="table-wrap"><table>
                      <thead><tr><th>Product</th><th>Units</th><th>Revenue</th></tr></thead>
                      <tbody>{r.byProduct.map((p) => <tr key={p.productId}><td>{p.name}</td><td>{p.units}</td><td>{money(p.revenueAed)}</td></tr>)}</tbody>
                    </table></div>
                  )}
                </section>
                <section className="card">
                  <h2>Attribution</h2>
                  <div className="notice warn" style={{ marginTop: 0 }}><strong>Not available.</strong> {r.attribution.reason}</div>
                  <p className="muted small">Orders are not credited to a campaign or ad. Simulated campaign results are shown on <Link to="/marketing">Ad performance</Link>, never mixed into these figures.</p>
                  {r.notes.map((n) => <p key={n} className="muted small">{n}</p>)}
                </section>
              </div>
            </div>
          );
        }}
      </Async>
    </>
  );
}
