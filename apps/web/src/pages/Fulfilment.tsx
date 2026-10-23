import { Link } from 'react-router-dom';
import { api, fmtDateTime, money } from '../api';
import { useWs } from '../auth';
import type { FulfilmentQueue, Order } from '../types';
import { Async, Empty, OpsDemoBanner, OrderStatusBadge, ShipmentBadge, useAsync } from '../ui';

function Section({ title, hint, orders, empty }: { title: string; hint: string; orders: Order[]; empty: string }) {
  return (
    <section className="card">
      <div className="row between wrap"><h2>{title} <span className="muted">({orders.length})</span></h2><span className="muted small">{hint}</span></div>
      {orders.length === 0 ? <Empty>{empty}</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Units</th><th>Shipment</th><th>Waiting since</th></tr></thead>
          <tbody>{orders.map((o) => (
            <tr key={o.id} className={o.delayed ? 'row-alert' : ''}>
              <td><Link to={`/orders/${o.id}`}>{o.orderNumber}</Link></td>
              <td>{o.customer.name}<div className="muted small">{o.delivery.emirate}</div></td>
              <td><OrderStatusBadge status={o.status} />{o.delayed && <> <span className="badge neg-badge">DELAYED</span></>}</td>
              <td>{o.units}</td>
              <td>{o.shipment ? <><ShipmentBadge status={o.shipment.status} />{o.shipment.trackingNumber && <div className="muted small">{o.shipment.trackingNumber}{o.shipment.simulated ? ' (demo)' : ''}</div>}{o.shipment.expectedDeliveryDate && <div className="muted small">due {o.shipment.expectedDeliveryDate}</div>}</> : <span className="muted">none</span>}</td>
              <td className="small">{fmtDateTime(o.shipment?.shippedAt ?? o.confirmedAt ?? o.createdAt)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}

export function Fulfilment() {
  const ws = useWs();
  const state = useAsync(() => api<FulfilmentQueue>(`${ws}/fulfilment`), [ws]);
  return (
    <>
      <div className="page-header"><div><h1>Fulfilment</h1><p className="page-desc">What needs packing, shipping or chasing, oldest first, with delays flagged.</p></div><button onClick={state.reload}>Refresh</button></div>
      <OpsDemoBanner what="Shipments are booked with a demo carrier. Tracking numbers start with MOCK- and no real parcel exists." />
      <Async state={state}>
        {(q) => (
          <>
            {q.delayedCount > 0 && <div className="notice error" role="alert">{q.delayedCount} shipment(s) are delayed: past their expected date or in transit for more than 3 days.</div>}
            <Section title="To process" hint="Confirmed, stock reserved" orders={q.toProcess} empty="Nothing waiting to be processed." />
            <Section title="Processing" hint="Being picked and packed" orders={q.processing} empty="Nothing is being processed." />
            <Section title="Ready to ship" hint="Packed, waiting for the carrier" orders={q.readyToShip} empty="Nothing is packed and waiting." />
            <Section title="In transit" hint="With the carrier" orders={q.inTransit} empty="Nothing is in transit." />
          </>
        )}
      </Async>
    </>
  );
}
