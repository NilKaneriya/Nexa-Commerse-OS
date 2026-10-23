import { Fragment, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errMessage, fmtDateTime } from '../api';
import { useAuth, useWs } from '../auth';
import type { InventoryRow, Movement } from '../types';
import { Async, Empty, Notice, useAsync } from '../ui';

const KIND_LABEL: Record<string, string> = { receive: 'Received', adjust: 'Removed', count: 'Stock count', reserve: 'Reserved for order', release: 'Released', ship: 'Shipped', return_restock: 'Returned to stock' };

export function Inventory() {
  const ws = useWs();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const lowOnly = params.get('low') === '1';
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const state = useAsync(() => api<{ items: InventoryRow[] }>(`${ws}/inventory?lowOnly=${lowOnly}&q=${encodeURIComponent(q.trim())}`), [ws, lowOnly, q]);

  return (
    <>
      <div className="page-header"><div><h1>Inventory</h1><p className="page-desc">Available = on hand minus reserved for confirmed orders. Stock cannot go below zero or below what open orders have reserved.</p></div></div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <div className="filters row wrap">
        <label className="inline-label"><input type="checkbox" checked={lowOnly} onChange={(e) => { const p = new URLSearchParams(params); if (e.target.checked) p.set('low', '1'); else p.delete('low'); setParams(p); }} /> Low or out of stock only</label>
        <label className="inline-label">Search<input type="search" value={q} placeholder="Product or SKU" onChange={(e) => setQ(e.target.value)} /></label>
      </div>
      <Async state={state}>
        {({ items }) => items.length === 0 ? <Empty>{lowOnly || q ? 'No products match.' : 'No products yet.'}</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Product</th><th>On hand</th><th>Reserved</th><th>Available</th><th>Reorder at</th><th>Status</th><th /></tr></thead>
            <tbody>{items.map((i) => (
              <Fragment key={i.productId}>
                <tr className={i.outOfStock ? 'row-alert' : ''}>
                  <td><Link to={`/products/${i.productId}`}>{i.name}</Link><div className="muted small">{i.sku}</div></td>
                  <td>{i.onHand}</td><td>{i.reserved}</td><td><strong>{i.available}</strong></td><td>{i.reorderLevel}</td>
                  <td>{!i.tracked ? <span className="badge">Not tracked</span> : i.outOfStock ? <span className="badge neg-badge">Out of stock</span> : i.lowStock ? <span className="badge warn-badge">Low stock</span> : <span className="badge pos-badge">OK</span>}</td>
                  <td className="actions">{can('write') && <button onClick={() => setOpen(open === i.productId ? null : i.productId)}>{open === i.productId ? 'Close' : 'Adjust / history'}</button>}</td>
                </tr>
                {open === i.productId && (
                  <tr><td colSpan={7}><Panel row={i} onDone={(t) => { setMsg({ kind: 'success', text: t }); state.reload(); }} onFail={(t) => setMsg({ kind: 'error', text: t })} /></td></tr>
                )}
              </Fragment>
            ))}</tbody>
          </table></div>
        )}
      </Async>
    </>
  );
}

function Panel({ row, onDone, onFail }: { row: InventoryRow; onDone: (t: string) => void; onFail: (t: string) => void }) {
  const ws = useWs();
  const [mode, setMode] = useState<'delta' | 'count'>('delta');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  const [reorder, setReorder] = useState(String(row.reorderLevel));
  const [busy, setBusy] = useState(false);
  const moves = useAsync(() => api<{ movements: Movement[] }>(`${ws}/inventory/${row.productId}/movements`), [ws, row.productId, row.onHand, row.reserved]);

  async function adjust(e: FormEvent) {
    e.preventDefault(); setBusy(true);
    try {
      const n = Number(value);
      await api(`${ws}/inventory/${row.productId}/adjust`, { method: 'POST', body: mode === 'delta' ? { delta: n, reason } : { setOnHand: n, reason } });
      onDone(`${row.name}: stock updated.`); setValue(''); setReason(''); moves.reload();
    } catch (e2) { onFail(errMessage(e2)); } finally { setBusy(false); }
  }
  async function saveReorder() {
    setBusy(true);
    try { await api(`${ws}/inventory/${row.productId}/reorder-level`, { method: 'PATCH', body: { reorderLevel: Number(reorder) } }); onDone(`${row.name}: reorder level saved.`); }
    catch (e2) { onFail(errMessage(e2)); } finally { setBusy(false); }
  }
  return (
    <div className="grid two">
      <div>
        <form className="form" onSubmit={adjust}>
          <h3>Change stock</h3>
          <label>Type<select aria-label="Adjustment type" value={mode} onChange={(e) => setMode(e.target.value as 'delta' | 'count')}><option value="delta">Add or remove units</option><option value="count">Set counted quantity</option></select></label>
          <label>{mode === 'delta' ? 'Change (+ receive, - remove)' : 'Counted on hand'}<input aria-label="Stock value" required type="number" value={value} onChange={(e) => setValue(e.target.value)} /></label>
          <label>Reason<input aria-label="Reason" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Delivery from supplier" /></label>
          <button className="primary" disabled={busy || value === '' || reason.trim().length < 3}>Save stock change</button>
        </form>
        <div className="row wrap"><label className="inline-label">Reorder level<input type="number" min={0} style={{ width: '6rem' }} value={reorder} onChange={(e) => setReorder(e.target.value)} /></label><button onClick={saveReorder} disabled={busy}>Save</button></div>
      </div>
      <div>
        <h3>Recent movements</h3>
        <Async state={moves}>
          {({ movements }) => movements.length === 0 ? <Empty>No movements yet.</Empty> : (
            <ul className="list">{movements.slice(0, 12).map((m) => (
              <li key={m.id}><span>{KIND_LABEL[m.kind] ?? m.kind} <strong>{m.quantity > 0 ? '+' : ''}{m.quantity}</strong>{m.orderNumber && <> · <Link to={`/orders/${m.orderId}`}>{m.orderNumber}</Link></>}{m.reason && <div className="muted small">{m.reason}</div>}</span><span className="muted small">{m.actor} · {fmtDateTime(m.createdAt)}</span></li>
            ))}</ul>
          )}
        </Async>
      </div>
    </div>
  );
}
