import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { useAuth, useWs } from '../auth';
import type { Supplier } from '../types';
import { Async, Empty, Notice, useAsync } from '../ui';
import { useConfirm } from '../components/Dialog';

type Filter = 'active' | 'archived' | 'all';
const errText = (e: unknown) =>
  e instanceof ApiError ? [e.message, ...(e.issues ?? []).map((i) => `${i.path}: ${i.message}`)].join(' · ') : 'Failed';

export function Suppliers() {
  const ws = useWs();
  const { can } = useAuth();
  const [filter, setFilter] = useState<Filter>('active');
  const state = useAsync(() => api<{ suppliers: Supplier[] }>(`${ws}/suppliers?archived=${filter}`), [ws, filter]);
  const confirm = useConfirm();
  const [editing, setEditing] = useState<Supplier | null>(null);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  async function setArchived(s: Supplier, archive: boolean) {
    if (archive && !(await confirm({ title: `Archive "${s.name}"?`, message: 'You will not be able to add new quotes from it until you restore it. Existing quotes are kept.', confirmLabel: 'Yes, archive', tone: 'danger' }))) return;
    setMsg(null);
    try {
      await api(`${ws}/suppliers/${s.id}/${archive ? 'archive' : 'restore'}`, { method: 'POST' });
      setMsg({ kind: 'success', text: `${s.name} ${archive ? 'archived' : 'restored'}.` });
      state.reload();
    } catch (e) {
      setMsg({ kind: 'error', text: errText(e) });
    }
  }

  return (
    <>
      <div className="page-header">
        <div><h1>Suppliers</h1><p className="page-desc">Companies you buy from. Record their quotations on a product, then compare them side by side under Quote comparison.</p></div>
        <label className="inline-label">Show
          <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
            <option value="active">Active</option><option value="archived">Archived</option><option value="all">All</option>
          </select>
        </label>
      </div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <Async state={state}>
        {({ suppliers }) => suppliers.length === 0 ? <Empty>{filter === 'archived' ? 'No archived suppliers.' : 'No suppliers yet.'}</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Name</th><th>Country</th><th>Reliability note</th><th>Quotes</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{suppliers.map((s) => (
              <tr key={s.id} className={s.archivedAt ? 'archived-row' : ''}>
                <td>{s.name}{s.archivedAt && <span className="badge"> archived</span>}</td><td>{s.country}</td><td>{s.reliabilityNote ?? ''}</td><td>{s.quoteCount}</td>
                <td className="actions">
                  {can('write') && !s.archivedAt && <button onClick={() => { setEditing(s); setMsg(null); }}>Edit</button>}
                  {can('write') && (s.archivedAt ? <button onClick={() => setArchived(s, false)}>Restore</button> : <button onClick={() => setArchived(s, true)}>Archive</button>)}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Async>
      {can('write') && (
        <SupplierForm key={editing?.id ?? 'new'} editing={editing}
          onCancel={() => setEditing(null)}
          onSaved={(text) => { setEditing(null); setMsg({ kind: 'success', text }); state.reload(); }} />
      )}
    </>
  );
}

function SupplierForm({ editing, onSaved, onCancel }: { editing: Supplier | null; onSaved: (msg: string) => void; onCancel: () => void }) {
  const ws = useWs();
  const [f, setF] = useState({
    name: editing?.name ?? '', country: editing?.country ?? '', contact: editing?.contact ?? '', reliabilityNote: editing?.reliabilityNote ?? '',
  });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const body = { ...f, contact: f.contact || null, reliabilityNote: f.reliabilityNote || null };
    try {
      if (editing) await api(`${ws}/suppliers/${editing.id}`, { method: 'PATCH', body });
      else await api(`${ws}/suppliers`, { method: 'POST', body });
      onSaved(editing ? `${f.name} updated.` : `${f.name} added.`);
    } catch (e2) {
      setErr(errText(e2));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={submit}>
      <h2>{editing ? `Edit ${editing.name}` : 'Add supplier'}</h2>
      {err && <Notice kind="error">{err}</Notice>}
      <label>Name<input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={200} /></label>
      <label>Country<input required value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} minLength={2} maxLength={80} /></label>
      <label>Contact<input value={f.contact} onChange={(e) => setF({ ...f, contact: e.target.value })} maxLength={300} /></label>
      <label>Reliability note<input value={f.reliabilityNote} onChange={(e) => setF({ ...f, reliabilityNote: e.target.value })} maxLength={500} /></label>
      <div className="row">
        <button className="primary" disabled={busy}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Save supplier'}</button>
        {editing && <button type="button" onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}
