import { Link } from 'react-router-dom';
import { ORDER_STATUSES, ORDER_STATUS_LABEL } from '@nexa/shared';
import { api, fmtDateTime, money } from '../api';
import { useWs } from '../auth';
import type { DailySummary, OperationsSummary, OpsProviders } from '../types';
import { Async, DemoBadge, Empty, OpsDemoBanner, useAsync } from '../ui';

const Tile = ({ label, value, to, bad }: { label: string; value: string | number; to?: string; bad?: boolean }) => {
  const inner = <><div className={`tile-value ${bad ? 'neg' : ''}`}>{value}</div><div className="muted small">{label}</div></>;
  return to ? <Link className="tile" to={to}>{inner}</Link> : <div className="tile">{inner}</div>;
};

export function Operations() {
  const ws = useWs();
  const summary = useAsync(() => api<OperationsSummary>(`${ws}/operations/summary`), [ws]);
  const providers = useAsync(() => api<OpsProviders>(`${ws}/operations/providers`), [ws]);
  const days = useAsync(() => api<{ summaries: DailySummary[] }>(`${ws}/operations/daily-summaries`), [ws]);

  return (
    <>
      <div className="page-header"><div><h1>Operations</h1><p className="page-desc">Orders, stock, shipments, returns and complaints that need attention, and the rules behind each alert.</p></div><button onClick={() => { summary.reload(); providers.reload(); days.reload(); }}>Refresh</button></div>
      <Async state={providers}>{(p) => <OpsDemoBanner what={p.notice} />}</Async>
      <Async state={summary}>
        {(s) => (
          <>
            <section className="card">
              <h2>Needs attention</h2>
              <div className="tiles" aria-label="Attention">
                <Tile label="Orders waiting for action" value={s.orders.awaitingAction} to="/orders" bad={s.orders.awaitingAction > 0} />
                <Tile label="Out of stock" value={s.inventory.outOfStock} to="/inventory?low=1" bad={s.inventory.outOfStock > 0} />
                <Tile label="Low on stock" value={s.inventory.lowStock} to="/inventory?low=1" bad={s.inventory.lowStock > 0} />
                <Tile label="Delayed shipments" value={s.fulfilment.delayed} to="/fulfilment" bad={s.fulfilment.delayed > 0} />
                <Tile label="Delivery exceptions" value={s.fulfilment.exceptions} to="/fulfilment" bad={s.fulfilment.exceptions > 0} />
                <Tile label="Returns awaiting a decision" value={s.returns.awaitingDecision} to="/returns" bad={s.returns.awaitingDecision > 0} />
                <Tile label="Unresolved complaints" value={s.complaints.open} to="/returns?tab=complaints" bad={s.complaints.overdue > 0} />
              </div>
              <p className="muted small">
                Rules: confirmed orders wait up to {s.thresholds.confirmedHours}h, processing {s.thresholds.processingHours}h, packed {s.thresholds.readyToShipHours}h; shipments are delayed after {s.thresholds.delayedDays} days in transit or past the expected date;
                complaints are overdue after {s.thresholds.complaintHours}h; returns after {s.thresholds.returnHours}h. {s.unannounced > 0 ? `${s.unannounced} item(s) are waiting to be announced by the next alert run.` : 'Everything above has been announced.'}
              </p>
            </section>

            <div className="grid two">
              <section className="card">
                <h2>Orders</h2>
                <div className="tiles">
                  <Tile label="Placed today" value={s.orders.createdToday} />
                  <Tile label="Booked today" value={money(s.orders.bookedTodayAed)} />
                  <Tile label="Delivered today" value={s.orders.deliveredToday} />
                  <Tile label="Open orders" value={s.orders.open} to="/orders" />
                </div>
                <ul className="list">{ORDER_STATUSES.filter((st) => s.orders.byStatus[st]).map((st) => (
                  <li key={st}><Link to={`/orders?status=${st}`}>{ORDER_STATUS_LABEL[st]}</Link><strong>{s.orders.byStatus[st]}</strong></li>
                ))}{Object.values(s.orders.byStatus).every((n) => !n) && <li className="muted">No orders yet</li>}</ul>
              </section>
              <section className="card">
                <h2>Inventory and fulfilment</h2>
                <div className="tiles">
                  <Tile label="Units on hand" value={s.inventory.unitsOnHand} to="/inventory" />
                  <Tile label="Units reserved" value={s.inventory.unitsReserved} />
                  <Tile label="To pack" value={s.fulfilment.toPack} to="/fulfilment" />
                  <Tile label="In transit" value={s.fulfilment.inTransit} to="/fulfilment" />
                </div>
                {s.inventory.untracked > 0 && <p className="muted small">{s.inventory.untracked} product(s) have no stock record yet, so they cannot be ordered.</p>}
              </section>
              <section className="card">
                <h2>Returns and complaints</h2>
                <ul className="list">
                  <li><Link to="/returns">Open returns</Link><strong>{s.returns.open}</strong></li>
                  <li><span>Refunds accepted by the demo provider</span><strong>{s.returns.refundSimulated}</strong></li>
                  <li><Link to="/returns?tab=complaints">Open complaints</Link><strong>{s.complaints.open}</strong></li>
                  <li><span>…older than {s.thresholds.complaintHours}h</span><strong className={s.complaints.overdue ? 'neg' : ''}>{s.complaints.overdue}</strong></li>
                  <li><span>…high severity</span><strong>{s.complaints.highSeverity}</strong></li>
                </ul>
              </section>
              <section className="card">
                <h2>Integrations</h2>
                <Async state={providers}>
                  {(p) => (
                    <ul className="list">{p.providers.map((x) => (
                      <li key={x.provider}><span>{x.provider}<div className="muted small">{x.demoMode ? `Needs: ${x.required.map((r) => r.env).join(', ')}` : 'Live'}</div></span><DemoBadge mode={x.mode} /></li>
                    ))}</ul>
                  )}
                </Async>
                <p className="muted small">Live shipping, payment and store connections are not enabled in this build, even if credentials are added.</p>
              </section>
            </div>
          </>
        )}
      </Async>
      <section className="card">
        <h2>Daily summaries</h2>
        <Async state={days}>
          {({ summaries }) => summaries.length === 0 ? <Empty>No daily summary yet. One is created each day at 18:00 (Dubai) by the n8n schedule.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Date</th><th>New orders</th><th>Booked</th><th>Delivered</th><th>Low stock</th><th>Delayed</th><th>Open complaints</th><th>Generated</th></tr></thead>
              <tbody>{summaries.map((d) => (
                <tr key={d.date}><td>{d.date}</td><td>{d.payload.orders.createdToday}</td><td>{money(d.payload.orders.bookedTodayAed)}</td><td>{d.payload.orders.deliveredToday}</td><td>{d.payload.inventory.lowStock}</td><td>{d.payload.fulfilment.delayed}</td><td>{d.payload.complaints.open}</td><td className="small">{fmtDateTime(d.generatedAt)}</td></tr>
              ))}</tbody>
            </table></div>
          )}
        </Async>
      </section>
    </>
  );
}
