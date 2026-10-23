import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, errMessage, fmtDateTime } from '../api';
import { useAuth, useWs } from '../auth';
import type { Consent, Lead, Member, ProductRow, Stage } from '../types';
import { Async, ConsentBadge, Empty, Notice, SOURCE_LABEL, STAGE_LABEL, StageBadge, useAsync } from '../ui';

const STAGES = Object.keys(STAGE_LABEL) as Stage[];
const SOURCES = Object.keys(SOURCE_LABEL);
const CONSENTS: { value: Consent; label: string }[] = [
  { value: 'unknown', label: 'Unknown (never asked)' }, { value: 'requested', label: 'Requested (waiting for an answer)' },
  { value: 'granted', label: 'Granted (opted in)' }, { value: 'withdrawn', label: 'Withdrawn (opted out)' },
];

interface Dup { id: string; name: string; stage: Stage; matchedOn: string[] }

export function Leads() {
  const ws = useWs();
  const { can } = useAuth();
  const [stage, setStage] = useState('');
  const [source, setSource] = useState('');
  const [assignee, setAssignee] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => { const t = setTimeout(() => setQ(search.trim()), 300); return () => clearTimeout(t); }, [search]);

  const qs = new URLSearchParams();
  if (stage) qs.set('stage', stage);
  if (source) qs.set('source', source);
  if (assignee) qs.set('assignee', assignee);
  if (q) qs.set('q', q);
  const state = useAsync(() => api<{ leads: Lead[] }>(`${ws}/leads?${qs}`), [ws, qs.toString()]);

  return (
    <>
      <div className="page-header">
        <div><h1>Leads</h1><p className="page-desc">People interested in your products, with their source, consent and next step.</p></div>
        {can('write') && <button className="primary" onClick={() => { setShowForm((s) => !s); setMsg(null); }}>{showForm ? 'Close' : 'Capture lead'}</button>}
      </div>
      {msg && <Notice kind="success">{msg}</Notice>}
      {showForm && <LeadForm onDone={(name) => { setShowForm(false); setMsg(`${name} added.`); state.reload(); }} />}

      <div className="filters row wrap">
        <label className="inline-label">Stage
          <select value={stage} onChange={(e) => setStage(e.target.value)}>
            <option value="">All</option>{STAGES.map((s) => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}
          </select></label>
        <label className="inline-label">Source
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">All</option>{SOURCES.map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
          </select></label>
        <label className="inline-label">Owner
          <select value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="">Everyone</option><option value="me">Me</option><option value="unassigned">Unassigned</option>
          </select></label>
        <label className="inline-label">Search
          <input type="search" value={search} placeholder="Name, phone or email" onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>

      <Async state={state}>
        {({ leads }) => leads.length === 0 ? (
          <Empty>{stage || source || assignee || q ? 'No leads match these filters.' : 'No leads yet. Capture your first lead.'}</Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Lead</th><th>Contact</th><th>Source</th><th>Consent</th><th>Stage</th><th>Owner</th><th>Next follow-up</th></tr></thead>
              <tbody>
                {leads.map((l) => (
                  <tr key={l.id}>
                    <td><Link to={`/leads/${l.id}`}>{l.name}</Link>{l.conversationCount > 0 && <div className="muted small">{l.conversationCount} conversation(s)</div>}</td>
                    <td>{l.phone}<div className="muted small">{l.email}</div></td>
                    <td>{SOURCE_LABEL[l.source] ?? l.source}</td>
                    <td><ConsentBadge consent={l.consentStatus} /></td>
                    <td><StageBadge stage={l.stage} /></td>
                    <td>{l.assignedName ?? <span className="muted">Unassigned</span>}</td>
                    <td>{l.nextDueAt ? <span className={new Date(l.nextDueAt) < new Date() ? 'neg' : ''}>{fmtDateTime(l.nextDueAt)}{new Date(l.nextDueAt) < new Date() ? ' (overdue)' : ''}</span> : <span className="muted">none</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Async>
    </>
  );
}

function LeadForm({ onDone }: { onDone: (name: string) => void }) {
  const ws = useWs();
  const [f, setF] = useState({ name: '', phone: '', email: '', source: 'manual', sourceDetail: '', consentStatus: 'unknown' as Consent, consentNote: '', productInterestId: '', assignedTo: '' });
  const [err, setErr] = useState<string | null>(null);
  const [dupFromServer, setDupFromServer] = useState<Dup[]>([]);
  const [dups, setDups] = useState<Dup[]>([]);
  const [busy, setBusy] = useState(false);
  const products = useAsync(() => api<{ products: ProductRow[] }>(`${ws}/products`), [ws]);
  const members = useAsync(() => api<{ members: Member[] }>(`${ws}/members`), [ws]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  // Live duplicate warning: runs when the phone or email field loses focus.
  async function checkDuplicates() {
    setDupFromServer([]); // a result from an earlier save attempt no longer applies once the fields change
    if (!f.phone.trim() && !f.email.trim()) { setDups([]); return; }
    try {
      const qs = new URLSearchParams();
      if (f.phone.trim()) qs.set('phone', f.phone.trim());
      if (f.email.trim()) qs.set('email', f.email.trim());
      setDups((await api<{ duplicates: Dup[] }>(`${ws}/leads/duplicates?${qs}`)).duplicates);
    } catch { setDups([]); /* the submit will report any real problem with the number or address */ }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setDupFromServer([]);
    try {
      await api(`${ws}/leads`, {
        method: 'POST',
        body: {
          name: f.name, phone: f.phone || null, email: f.email || null, source: f.source, sourceDetail: f.sourceDetail || null,
          consentStatus: f.consentStatus, consentNote: f.consentNote || null,
          productInterestId: f.productInterestId || null, assignedTo: f.assignedTo || null,
        },
      });
      onDone(f.name);
    } catch (e2) {
      setErr(errMessage(e2));
      const details = e2 instanceof ApiError && (e2.body as { details?: { duplicates?: Dup[] } } | undefined)?.details;
      if (details && details.duplicates) setDupFromServer(details.duplicates);
    } finally {
      setBusy(false);
    }
  }

  const shown = dupFromServer.length ? dupFromServer : dups;
  return (
    <form className="card form" onSubmit={submit}>
      <h2>Capture lead</h2>
      {err && <Notice kind="error">{err}</Notice>}
      {shown.length > 0 && (
        <div className="notice warn" role="alert">
          <strong>Possible duplicate.</strong> A lead with the same {shown[0]!.matchedOn.join(' and ')} already exists:
          <ul>{shown.map((d) => <li key={d.id}><Link to={`/leads/${d.id}`}>{d.name}</Link> ({STAGE_LABEL[d.stage]}, matched on {d.matchedOn.join(' and ')})</li>)}</ul>
          Open the existing lead instead of creating a copy.
        </div>
      )}
      <label>Name<input required value={f.name} onChange={set('name')} maxLength={200} /></label>
      <label>Phone<input value={f.phone} onChange={set('phone')} onBlur={checkDuplicates} placeholder="050 123 4567 or +971…" maxLength={40} /></label>
      <label>Email<input type="email" value={f.email} onChange={set('email')} onBlur={checkDuplicates} maxLength={254} /></label>
      <p className="muted small">A phone number or an email address is required.</p>
      <label>Where did this lead come from?
        <select value={f.source} onChange={set('source')}>{SOURCES.map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}</select></label>
      <label>Source detail (campaign, event, page)<input value={f.sourceDetail} onChange={set('sourceDetail')} maxLength={200} /></label>
      <label>Messaging consent
        <select value={f.consentStatus} onChange={set('consentStatus')}>{CONSENTS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select></label>
      <label>How consent was given (optional)<input value={f.consentNote} onChange={set('consentNote')} maxLength={500} /></label>
      <label>Interested in
        <select value={f.productInterestId} onChange={set('productInterestId')}>
          <option value="">Not sure yet</option>
          {products.data?.products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
      <label>Assign to
        <select value={f.assignedTo} onChange={set('assignedTo')}>
          <option value="">Unassigned</option>
          {members.data?.members.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
        </select></label>
      <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save lead'}</button>
    </form>
  );
}
