import { useState, type FormEvent } from 'react';
import { api, errMessage } from '../api';
import { useAuth, useWs } from '../auth';
import type { Audience } from '../types';
import { Async, Empty, Notice, useAsync } from '../ui';
import { useConfirm } from '../components/Dialog';

const LOCATIONS = ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Ras Al Khaimah', 'Fujairah', 'Umm Al Quwain', 'All UAE'];

export function Audiences() {
  const ws = useWs();
  const { can } = useAuth();
  const [archived, setArchived] = useState(false);
  const state = useAsync(() => api<{ audiences: Audience[] }>(`${ws}/audiences?archived=${archived}`), [ws, archived]);
  const confirm = useConfirm();
  const [editing, setEditing] = useState<Audience | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  async function setArchivedFlag(a: Audience, archive: boolean) {
    if (archive && !(await confirm({ title: `Archive "${a.name}"?`, message: 'It will no longer be offered for new campaigns. You can restore it later.', confirmLabel: 'Yes, archive', tone: 'danger' }))) return;
    setMsg(null);
    try { await api(`${ws}/audiences/${a.id}/${archive ? 'archive' : 'restore'}`, { method: 'POST' }); setMsg({ kind: 'success', text: `${a.name} ${archive ? 'archived' : 'restored'}.` }); state.reload(); }
    catch (e) { setMsg({ kind: 'error', text: errMessage(e) }); }
  }

  return (
    <>
      <div className="page-header">
        <div><h1>Audiences</h1><p className="page-desc">Reusable target audiences for campaigns. These are proposals, not Meta audience data.</p></div>
        <div className="row wrap">
          <label className="inline-label"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Show archived</label>
          {can('write') && <button className="primary" onClick={() => { setEditing(null); setShowForm((s) => !s); }}>{showForm && !editing ? 'Close' : 'New audience'}</button>}
        </div>
      </div>
      <p className="muted small">An audience describes who an ad set targets. Changing who an audience targets changes every campaign that uses it, so approvals for those campaigns are withdrawn. These are planning definitions only: nothing is sent to Meta.</p>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {(showForm || editing) && <AudienceForm key={editing?.id ?? 'new'} editing={editing} onDone={(text) => { setShowForm(false); setEditing(null); setMsg({ kind: 'success', text }); state.reload(); }} onCancel={() => { setShowForm(false); setEditing(null); }} />}
      <Async state={state}>
        {({ audiences }) => audiences.length === 0 ? <Empty>{archived ? 'No archived audiences.' : 'No audiences yet.'}</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Name</th><th>Ages</th><th>Locations</th><th>Interests</th><th>Campaigns</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{audiences.map((a) => (
              <tr key={a.id} className={a.archivedAt ? 'archived-row' : ''}>
                <td>{a.name}{a.source === 'planner' && <span className="badge"> from planner</span>}{a.rationale && <div className="muted small">{a.rationale}</div>}</td>
                <td>{a.ageMin} to {a.ageMax}</td><td>{a.locations.join(', ')}</td><td>{a.interests.join(', ') || <span className="muted">none</span>}</td><td>{a.campaignCount}</td>
                <td className="actions">{can('write') && (a.archivedAt ? <button onClick={() => setArchivedFlag(a, false)}>Restore</button> : <><button onClick={() => { setEditing(a); setShowForm(true); }}>Edit</button><button onClick={() => setArchivedFlag(a, true)}>Archive</button></>)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Async>
    </>
  );
}

function AudienceForm({ editing, onDone, onCancel }: { editing: Audience | null; onDone: (msg: string) => void; onCancel: () => void }) {
  const ws = useWs();
  const [f, setF] = useState({ name: editing?.name ?? '', ageMin: String(editing?.ageMin ?? 18), ageMax: String(editing?.ageMax ?? 65), locations: editing?.locations ?? ['All UAE'], interests: (editing?.interests ?? []).join(', '), rationale: editing?.rationale ?? '' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = (l: string) => setF((p) => ({ ...p, locations: p.locations.includes(l) ? p.locations.filter((x) => x !== l) : [...p.locations, l] }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null);
    const body = { name: f.name, ageMin: Number(f.ageMin), ageMax: Number(f.ageMax), locations: f.locations, interests: f.interests.split(',').map((x) => x.trim()).filter(Boolean), rationale: f.rationale || null };
    try {
      if (editing) await api(`${ws}/audiences/${editing.id}`, { method: 'PATCH', body }); else await api(`${ws}/audiences`, { method: 'POST', body });
      onDone(editing ? `${f.name} updated.` : `${f.name} created.`);
    } catch (e2) { setErr(errMessage(e2)); } finally { setBusy(false); }
  }

  return (
    <form className="card form" onSubmit={submit}>
      <h2>{editing ? `Edit ${editing.name}` : 'New audience'}</h2>
      {err && <Notice kind="error">{err}</Notice>}
      <label>Name<input required value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <div className="row"><label>Minimum age<input type="number" min="18" max="65" value={f.ageMin} onChange={(e) => setF({ ...f, ageMin: e.target.value })} /></label>
        <label>Maximum age<input type="number" min="18" max="65" value={f.ageMax} onChange={(e) => setF({ ...f, ageMax: e.target.value })} /></label></div>
      <fieldset><legend className="small muted">Locations</legend>
        <div className="row wrap">{LOCATIONS.map((l) => <label key={l} className="inline-label"><input type="checkbox" checked={f.locations.includes(l)} onChange={() => toggle(l)} /> {l}</label>)}</div></fieldset>
      <label>Interests (comma separated)<input value={f.interests} onChange={(e) => setF({ ...f, interests: e.target.value })} /></label>
      <label>Why this audience (optional)<input value={f.rationale} maxLength={600} onChange={(e) => setF({ ...f, rationale: e.target.value })} /></label>
      <div className="row"><button className="primary" disabled={busy || f.locations.length === 0}>{busy ? 'Saving…' : editing ? 'Save audience' : 'Create audience'}</button><button type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
