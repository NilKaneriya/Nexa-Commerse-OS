import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errMessage, fmtDateTime, money, timeAgo } from '../api';
import { useAuth, useWs } from '../auth';
import { notificationLink } from '../components/notifications';
import { EmptyState, ErrorPanel, Skeleton } from '../components/Feedback';
import { nextActionFor, isDemoOrder } from '../components/productNext';
import { Kpi, PageHeader, SectionTitle, SourceTag, StatusPill, type Tone } from '../components/Primitives';
import { NextActionList, WorkflowProgress, currentStage } from '../components/Workflow';
import type { IntegrationInfo, Notification, Order, Overview as OverviewData, ProductRow, QuoteComparisonRow, SalesReport, Stage, WorkflowResponse } from '../types';
import { Async, BandBadge, CAMPAIGN_STATUS_LABEL, Empty, Notice, OrderStatusBadge, SimulatedBadge, STAGE_LABEL, useAsync, type AsyncState } from '../ui';

const SK = () => <div className="sk-kpis">{[0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="sk-block" />)}</div>;

/** Renders a section from one request: skeleton while loading, an inline error with retry, otherwise the content. */
function Section<T>({ state, title, to, linkLabel, children, flush }: { state: AsyncState<T>; title: string; to?: string; linkLabel?: string; children: (d: T) => React.ReactNode; flush?: boolean }) {
  return (
    <section className={`card${flush ? ' panel-flush' : ''}`}>
      <SectionTitle title={title} to={to} linkLabel={linkLabel} />
      {state.loading && !state.data ? <div className="skeleton-stack"><Skeleton className="sk-line" /><Skeleton className="sk-line" style={{ width: '80%' }} /><Skeleton className="sk-line" style={{ width: '65%' }} /></div>
        : state.error ? <ErrorPanel title="Could not load this section" onRetry={state.reload}>{state.error}</ErrorPanel>
        : state.data ? children(state.data) : null}
    </section>
  );
}

export function Overview() {
  const ws = useWs();
  const { workspace, can } = useAuth();
  const overview = useAsync(() => api<OverviewData>(`${ws}/overview`), [ws]);
  const workflow = useAsync(() => api<WorkflowResponse>(`${ws}/workflow`), [ws]);
  const sales = useAsync(() => api<SalesReport>(`${ws}/sales/report?days=30`), [ws]);
  const products = useAsync(() => api<{ products: ProductRow[] }>(`${ws}/products`), [ws]);
  const quotes = useAsync(() => api<{ quotes: QuoteComparisonRow[] }>(`${ws}/quotes`), [ws]);
  const orders = useAsync(() => api<{ orders: Order[]; total: number }>(`${ws}/orders?limit=6`), [ws]);
  const integrations = useAsync(() => api<{ integrations: IntegrationInfo[] }>(`${ws}/integrations`), [ws]);

  const focus = workflow.data ? currentStage(workflow.data.stages) : undefined;
  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Dubai' });

  return (
    <>
      <PageHeader
        title="Overview"
        description={`${workspace?.name ?? 'Your workspace'} · ${today}`}
        meta={<><span className="muted small">Region: United Arab Emirates · Currency: AED</span><span className="muted small">Figures are real unless labelled Estimate, Simulated or Demo.</span></>}
        actions={focus
          ? <Link className="button primary-link" to={focus.href}>Continue: {focus.title}</Link>
          : can('write') ? <Link className="button primary-link" to="/products">Add a product</Link> : undefined}
      />

      {overview.loading && !overview.data ? <SK /> : overview.error ? <ErrorPanel title="Could not load the overview" onRetry={overview.reload}>{overview.error}</ErrorPanel> : overview.data && (
        <div className="kpi-grid">
          <Kpi label="Opportunities to review" value={(overview.data.products.byStatus.idea ?? 0) + (overview.data.products.byStatus.researching ?? 0)} hint="Ideas and products being researched" to="/products" />
          <Kpi label="With a verified supplier quote" value={products.data ? products.data.products.filter((p) => p.hasVerifiedQuote).length : '…'} hint={products.data ? `of ${products.data.products.length} products` : undefined} to="/suppliers/quotes" />
          <Kpi label="Campaigns awaiting approval" value={overview.data.marketing.byStatus.pending_approval ?? 0} hint="Nothing runs until approved" to="/marketing/approvals" bad={(overview.data.marketing.byStatus.pending_approval ?? 0) > 0} />
          <Kpi label="Active campaigns" tag={<SourceTag kind="simulated" />} value={(overview.data.marketing.byStatus.active ?? 0) + (overview.data.marketing.byStatus.paused ?? 0)} hint="Simulated: nothing is published to Meta" to="/campaigns" />
          <Kpi label="Real orders, 30 days" tag={<SourceTag kind="real" />} value={sales.data ? sales.data.totals.orders : '…'} hint={sales.data ? `${money(sales.data.totals.revenueAed)} revenue${sales.data.totals.demoOrders ? ` · ${sales.data.totals.demoOrders} demo orders excluded` : ''}` : undefined} to="/sales/report" />
          <Kpi label="Ad spend" tag={<SourceTag kind="simulated" />} value={money(overview.data.marketing.simulatedSpendAed)} hint="Simulated. No real ad spend: Meta is not connected" to="/marketing" />
        </div>
      )}

      <div className="stack-lg">
        {workflow.loading && !workflow.data ? <div className="card"><div className="skeleton-stack"><Skeleton className="sk-title" /><Skeleton className="sk-block" /></div></div>
          : workflow.error ? <ErrorPanel title="Could not load the workflow" onRetry={workflow.reload}>{workflow.error}</ErrorPanel>
          : workflow.data && <WorkflowProgress stages={workflow.data.stages} note={workflow.data.notes.join(' ')} />}

        <div className="two-col">
          <Section state={workflow} title="Next actions">{(w) => <NextActionList actions={w.nextActions} />}</Section>
          <Section state={overview} title="Business snapshot">{(o) => <Snapshot o={o} />}</Section>
        </div>

        <div className="grid-3">
          <Section state={products} title="Product research activity" to="/products">{({ products: ps }) => {
            const rows = [...ps].filter((p) => !p.archivedAt).sort((a, b) => (b.latestEvidenceAt ?? b.latestScore?.computedAt ?? '').localeCompare(a.latestEvidenceAt ?? a.latestScore?.computedAt ?? '')).slice(0, 5);
            return rows.length === 0 ? <Empty>No products yet. Add your first product idea.</Empty> : (
              <ul className="list">{rows.map((p) => (
                <li key={p.id}><span><Link to={`/products/${p.id}`}>{p.name}</Link><div className="muted small">{p.latestEvidenceAt ? `Evidence ${timeAgo(p.latestEvidenceAt)}` : 'No evidence yet'} · {nextActionFor(p).label}</div></span>{p.latestScore ? <span><strong>{p.latestScore.total.toFixed(1)}</strong> <BandBadge band={p.latestScore.band} /></span> : <span className="muted small">not scored</span>}</li>
              ))}</ul>
            );
          }}</Section>
          <Section state={quotes} title="Supplier quote activity" to="/suppliers/quotes">{({ quotes: qs }) => {
            const rows = [...qs].sort((a, b) => b.quotedAt.localeCompare(a.quotedAt)).slice(0, 5);
            return rows.length === 0 ? <Empty>No supplier quotations yet.</Empty> : (
              <ul className="list">{rows.map((q) => (
                <li key={q.id}><span>{q.productName}<div className="muted small">{q.supplierName} · quoted {timeAgo(q.quotedAt)}</div></span><span>{money(q.landedCostAed)} <SourceTag kind={q.quality === 'verified' ? 'verified' : q.quality === 'estimate' ? 'estimate' : 'assumption'} /></span></li>
              ))}</ul>
            );
          }}</Section>
          <Section state={orders} title="Recent orders" to="/orders">{({ orders: os }) => os.length === 0 ? <Empty>No orders yet.</Empty> : (
            <ul className="list">{os.map((o) => (
              <li key={o.id}><span><Link to={`/orders/${o.id}`}>{o.orderNumber}</Link> {isDemoOrder(o) && <SourceTag kind="demo" />}<div className="muted small">{o.customer.name}</div></span><span>{money(o.totalAed)} <OrderStatusBadge status={o.status} /></span></li>
            ))}</ul>
          )}</Section>
        </div>

        <div className="grid-3">
          <Section state={integrations} title="Integrations needing attention" to="/integrations" linkLabel="Manage">{({ integrations: list }) => {
            const need = list.filter((i) => i.status !== 'connected');
            return need.length === 0 ? <EmptyState icon="check" title="All integrations are connected" /> : (
              <ul className="list">{need.map((i) => {
                const tone: Tone = i.status === 'error' ? 'danger' : i.status === 'demo' ? 'warn' : 'muted';
                return <li key={i.provider}><span>{i.label}<div className="muted small">{i.lastError ?? (i.missingCredentials.length ? `${i.missingCredentials.length} setting(s) missing` : 'Demo mode')}</div></span><StatusPill tone={tone}>{i.status === 'demo' ? 'Demo mode' : i.status === 'error' ? 'Error' : 'Not configured'}</StatusPill></li>;
              })}</ul>
            );
          }}</Section>
          <Section state={overview} title="Automation" to="/automation" linkLabel="Open automation centre">{(o) => o.automation.recentRuns.length === 0 ? <Empty>No workflow runs yet.</Empty> : (
            <ul className="list">{o.automation.recentRuns.map((r) => (
              <li key={r.id}><span>{r.workflowKey}</span><span><span className={`badge run-${r.status}`}>{r.status}</span> <span className="muted small">{timeAgo(r.startedAt)}</span></span></li>
            ))}</ul>
          )}</Section>
          <Reminders />
        </div>

        <Section state={overview} title="Top scored products" to="/products">{(o) => o.products.topScored.length === 0 ? (
          <Empty>No scores yet. Add a supplier quote, then score a product or run the Automation workflow.</Empty>
        ) : (
          <ul className="list">{o.products.topScored.map((p) => (
            <li key={p.id}><Link to={`/products/${p.id}`}>{p.name}</Link><span><strong>{p.total.toFixed(1)}</strong> <BandBadge band={p.band} /></span></li>
          ))}</ul>
        )}</Section>
      </div>
    </>
  );
}

/** Leads, marketing and operations at a glance. Every number links to the page that holds the detail. */
function Snapshot({ o }: { o: OverviewData }) {
  return (
    <div className="stack-lg" style={{ gap: '1rem' }}>
      <div>
        <h3 style={{ marginTop: 0 }}>Leads and inbox</h3>
        <p className="muted small" style={{ margin: '0 0 .25rem' }}>
          {(Object.keys(STAGE_LABEL) as Stage[]).filter((st) => o.crm.byStage[st]).map((st) => `${o.crm.byStage[st]} ${STAGE_LABEL[st].toLowerCase()}`).join(' · ') || 'No leads yet'}
        </p>
        <ul className="list">
          <li><Link to="/follow-ups">Follow-ups overdue</Link><strong className={o.crm.followUpsOverdue ? 'neg' : ''}>{o.crm.followUpsOverdue}</strong></li>
          <li><Link to="/inbox">Open conversations</Link><strong>{o.crm.openConversations}</strong></li>
          <li><Link to="/inbox">Waiting for a person</Link><strong className={o.crm.needsHuman ? 'neg' : ''}>{o.crm.needsHuman}</strong></li>
        </ul>
      </div>
      <div>
        <h3>Marketing <SimulatedBadge /></h3>
        <ul className="list">
          {(Object.keys(CAMPAIGN_STATUS_LABEL) as (keyof typeof CAMPAIGN_STATUS_LABEL)[]).filter((k) => o.marketing.byStatus[k as 'draft']).map((k) => (
            <li key={k}><Link to={`/campaigns?status=${k}`}>{CAMPAIGN_STATUS_LABEL[k]}</Link><strong>{o.marketing.byStatus[k as 'draft']}</strong></li>
          ))}
          {Object.keys(o.marketing.byStatus).length === 0 && <li className="muted">No campaigns yet</li>}
        </ul>
        <p className="muted small" style={{ margin: '.25rem 0 0' }}>Simulated spend on live and paused campaigns: {money(o.marketing.simulatedSpendAed)} of {money(o.marketing.liveCapAed)} in caps. Demo numbers, not Meta data.</p>
      </div>
      <div>
        <h3>Operations <SimulatedBadge /></h3>
        <ul className="list">
          <li><Link to="/orders">Open orders</Link><strong>{o.operations.orders.open}</strong></li>
          <li><Link to="/orders">Waiting for action</Link><strong className={o.operations.orders.awaitingAction ? 'neg' : ''}>{o.operations.orders.awaitingAction}</strong></li>
          <li><Link to="/inventory?low=1">Low or out of stock</Link><strong className={o.operations.inventory.lowStock ? 'neg' : ''}>{o.operations.inventory.lowStock}</strong></li>
          <li><Link to="/fulfilment">Delayed shipments</Link><strong className={o.operations.fulfilment.delayed ? 'neg' : ''}>{o.operations.fulfilment.delayed}</strong></li>
          <li><Link to="/returns">Open returns</Link><strong>{o.operations.returns.open}</strong></li>
          <li><Link to="/returns?tab=complaints">Open complaints</Link><strong className={o.operations.complaints.overdue ? 'neg' : ''}>{o.operations.complaints.open}</strong></li>
        </ul>
        <p className="muted small" style={{ margin: '.25rem 0 0' }}>Shipping, payments and the store are in demo mode: shipments and refunds are simulated.</p>
      </div>
    </div>
  );
}

function Reminders() {
  const ws = useWs();
  const state = useAsync(() => api<{ notifications: Notification[] }>(`${ws}/notifications`), [ws]);
  const [err, setErr] = useState<string | null>(null);
  async function read(path: string) {
    setErr(null);
    try { await api(`${ws}/notifications/${path}`, { method: 'POST' }); state.reload(); } catch (e) { setErr(errMessage(e)); }
  }
  return (
    <section className="card">
      <div className="section-title"><h2>Reminders</h2>
        <button onClick={() => read('read-all')} disabled={!state.data?.notifications.some((n) => !n.readAt)}>Mark all read</button></div>
      {err && <Notice kind="error">{err}</Notice>}
      <Async state={state}>
        {({ notifications }) => notifications.length === 0 ? <Empty>No reminders. They appear when a follow-up becomes due.</Empty> : (
          <ul className="list">{notifications.slice(0, 6).map((n) => {
            const link = notificationLink(n);
            return (
              <li key={n.id} className={n.readAt ? 'read' : 'unread'}>
                <span>{link ? <Link to={link}>{n.title}</Link> : n.title}<div className="muted small">{n.body} {fmtDateTime(n.createdAt)}</div></span>
                {!n.readAt && <button onClick={() => read(`${n.id}/read`)}>Mark read</button>}
              </li>
            );
          })}</ul>
        )}
      </Async>
    </section>
  );
}
