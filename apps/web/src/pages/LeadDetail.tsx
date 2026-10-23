import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, errMessage, fmtDateTime, isoToLocal, localToIso } from '../api';
import { useAuth, useWs } from '../auth';
import type { Consent, HistoryEvent, LeadDetailResponse, Member, ProductRow, Stage, Task } from '../types';
import { Async, ConsentBadge, CONSENT_LABEL, Empty, Notice, SOURCE_LABEL, STAGE_LABEL, StageBadge, useAsync } from '../ui';

const STAGES = Object.keys(STAGE_LABEL) as Stage[];
const SOURCES = Object.keys(SOURCE_LABEL);

const ACTION_LABEL: Record<string, string> = {
  'lead.created': 'Lead created', 'lead.updated': 'Details changed', 'lead.consent_changed': 'Consent changed', 'lead.stage_changed': 'Stage changed',
  'lead.assigned': 'Owner changed', 'lead.note_added': 'Note added', 'lead.follow_up_scheduled': 'Follow-up scheduled', 'lead.task_created': 'Task created',
  'lead.task_done': 'Task completed', 'lead.task_cancelled': 'Task cancelled', 'lead.task_open': 'Task reopened', 'lead.task_updated': 'Task changed',
  'lead.follow_up_reminded': 'Reminder sent',
};
const describe = (e: HistoryEvent): string => {
  const m = e.metadata as Record<string, string | null | undefined>;
  if (e.action === 'lead.stage_changed') return `${m.from} → ${m.to}${m.reason ? ` (${m.reason})` : ''}`;
  if (e.action === 'lead.consent_changed') return `${m.from} → ${m.to}`;
  if (e.action === 'lead.created') return `source ${m.source}, consent ${m.consent}`;
  return '';
};

export function LeadDetail() {
  const { id = '' } = useParams();
  const ws = useWs();
  const state = useAsync(() => api<LeadDetailResponse>(`${ws}/leads/${id}`), [ws, id]);
  const history = useAsync(() => api<{ events: HistoryEvent[] }>(`${ws}/leads/${id}/history`), [ws, id]);
  const reload = () => { state.reload(); history.reload(); };

  return (
    <Async state={state}>
      {(d) => (
        <>
          <p><Link to="/leads">← Leads</Link></p>
          <div className="row wrap"><h1>{d.lead.name}</h1><StageBadge stage={d.lead.stage} /><ConsentBadge consent={d.lead.consentStatus} /></div>
          <p className="muted">{d.lead.phone} {d.lead.email && `· ${d.lead.email}`} · from {SOURCE_LABEL[d.lead.source] ?? d.lead.source}{d.lead.sourceDetail ? ` (${d.lead.sourceDetail})` : ''} · added {fmtDateTime(d.lead.createdAt)}</p>
          {d.lead.stage === 'lost' && <Notice kind="info">Lost: {d.lead.lostReason}</Notice>}
          <div className="grid two">
            <div className="stack">
              <PipelineCard detail={d} onChange={reload} />
              <ConsentCard detail={d} onChange={reload} />
              <DetailsCard detail={d} onChange={reload} />
            </div>
            <div className="stack">
              <TasksCard detail={d} onChange={reload} />
              <NotesCard detail={d} onChange={reload} />
              <section className="card">
                <h2>Conversations</h2>
                {d.conversations.length === 0 ? <Empty>No conversations linked to this lead.</Empty> : (
                  <ul className="list">{d.conversations.map((c) => (
                    <li key={c.id}><Link to={`/inbox?c=${c.id}`}>{c.channel} conversation</Link><span className="muted small">{c.status === 'needs_human' ? 'needs a person · ' : ''}{fmtDateTime(c.lastMessageAt)}</span></li>
                  ))}</ul>
                )}
              </section>
            </div>
          </div>
          <section className="card">
            <h2>History</h2>
            <Async state={history}>
              {({ events }) => events.length === 0 ? <Empty>No history yet.</Empty> : (
                <ul className="list">{events.map((e) => (
                  <li key={e.id}><span><strong>{ACTION_LABEL[e.action] ?? e.action}</strong> <span className="muted small">{describe(e)}</span></span><span className="muted small">{e.actor} · {fmtDateTime(e.createdAt)}</span></li>
                ))}</ul>
              )}
            </Async>
          </section>
        </>
      )}
    </Async>
  );
}

function useFlash() {
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  return { msg, ok: (text: string) => setMsg({ kind: 'success', text }), fail: (e: unknown) => setMsg({ kind: 'error', text: errMessage(e) }), clear: () => setMsg(null) };
}

function PipelineCard({ detail, onChange }: { detail: LeadDetailResponse; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const members = useAsync(() => api<{ members: Member[] }>(`${ws}/members`), [ws]);
  const l = detail.lead;
  const [stage, setStage] = useState<Stage>(l.stage);
  const [reason, setReason] = useState('');
  const flash = useFlash();

  async function move() {
    flash.clear();
    try {
      await api(`${ws}/leads/${l.id}/stage`, { method: 'POST', body: { stage, ...(stage === 'lost' ? { lostReason: reason } : {}) } });
      flash.ok(`Moved to ${STAGE_LABEL[stage]}.`);
      onChange();
    } catch (e) { flash.fail(e); }
  }
  async function assign(userId: string) {
    flash.clear();
    try { await api(`${ws}/leads/${l.id}/assign`, { method: 'POST', body: { userId: userId || null } }); flash.ok('Owner updated.'); onChange(); }
    catch (e) { flash.fail(e); }
  }

  return (
    <section className="card">
      <h2>Pipeline</h2>
      {flash.msg && <Notice kind={flash.msg.kind}>{flash.msg.text}</Notice>}
      <div className="row wrap">
        <label className="inline-label">Stage
          <select value={stage} disabled={!can('write')} onChange={(e) => setStage(e.target.value as Stage)}>{STAGES.map((s) => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}</select></label>
        {stage === 'lost' && <label className="inline-label">Reason<input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why was it lost?" maxLength={300} /></label>}
        {can('write') && <button onClick={move} disabled={stage === l.stage && stage !== 'lost'}>Move stage</button>}
      </div>
      <div className="row wrap" style={{ marginTop: '.75rem' }}>
        <label className="inline-label">Owner
          <select value={l.assignedTo ?? ''} disabled={!can('write')} onChange={(e) => assign(e.target.value)}>
            <option value="">Unassigned</option>{members.data?.members.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
          </select></label>
      </div>
    </section>
  );
}

function ConsentCard({ detail, onChange }: { detail: LeadDetailResponse; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const l = detail.lead;
  const [status, setStatus] = useState<Consent>(l.consentStatus);
  const [note, setNote] = useState(l.consentNote ?? '');
  const flash = useFlash();
  async function save() {
    flash.clear();
    try { await api(`${ws}/leads/${l.id}`, { method: 'PATCH', body: { consentStatus: status, consentNote: note || null } }); flash.ok('Consent saved.'); onChange(); }
    catch (e) { flash.fail(e); }
  }
  return (
    <section className="card">
      <h2>Messaging consent</h2>
      <p className="muted small">Without consent you may only reply within 24 hours of the customer's own message. Someone who opted out is never messaged.{l.consentUpdatedAt && ` Last changed ${fmtDateTime(l.consentUpdatedAt)}.`}</p>
      {flash.msg && <Notice kind={flash.msg.kind}>{flash.msg.text}</Notice>}
      <div className="form">
        <label>Status<select value={status} disabled={!can('write')} onChange={(e) => setStatus(e.target.value as Consent)}>
          {(Object.keys(CONSENT_LABEL) as Consent[]).map((c) => <option key={c} value={c}>{CONSENT_LABEL[c]}</option>)}</select></label>
        <label>How consent was given<input value={note} disabled={!can('write')} onChange={(e) => setNote(e.target.value)} maxLength={500} /></label>
        {can('write') && <button onClick={save} disabled={status === l.consentStatus && note === (l.consentNote ?? '')}>Save consent</button>}
      </div>
    </section>
  );
}

function DetailsCard({ detail, onChange }: { detail: LeadDetailResponse; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const l = detail.lead;
  const products = useAsync(() => api<{ products: ProductRow[] }>(`${ws}/products`), [ws]);
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ name: l.name, phone: l.phone ?? '', email: l.email ?? '', source: l.source, sourceDetail: l.sourceDetail ?? '', productInterestId: l.productInterestId ?? '' });
  const flash = useFlash();

  async function save(e: FormEvent) {
    e.preventDefault();
    flash.clear();
    try {
      await api(`${ws}/leads/${l.id}`, { method: 'PATCH', body: { name: f.name, phone: f.phone || null, email: f.email || null, source: f.source, sourceDetail: f.sourceDetail || null, productInterestId: f.productInterestId || null } });
      setEditing(false);
      flash.ok('Details updated.');
      onChange();
    } catch (e2) { flash.fail(e2); }
  }

  return (
    <section className="card">
      <div className="row between"><h2>Details</h2>{can('write') && !editing && <button onClick={() => { setEditing(true); flash.clear(); }}>Edit details</button>}</div>
      {flash.msg && <Notice kind={flash.msg.kind}>{flash.msg.text}</Notice>}
      {!editing ? (
        <table className="kv"><tbody>
          <tr><td>Phone</td><td>{l.phone ?? 'none'}{l.phoneNormalized && l.phoneNormalized !== l.phone ? ` (${l.phoneNormalized})` : ''}</td></tr>
          <tr><td>Email</td><td>{l.email ?? 'none'}</td></tr>
          <tr><td>Source</td><td>{SOURCE_LABEL[l.source] ?? l.source}</td></tr>
          <tr><td>Interested in</td><td>{l.productInterestName ?? 'not set'}</td></tr>
        </tbody></table>
      ) : (
        <form className="form" onSubmit={save}>
          <label>Name<input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={200} /></label>
          <label>Phone<input value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} maxLength={40} /></label>
          <label>Email<input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} maxLength={254} /></label>
          <label>Source<select value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })}>{SOURCES.map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}</select></label>
          <label>Source detail<input value={f.sourceDetail} onChange={(e) => setF({ ...f, sourceDetail: e.target.value })} maxLength={200} /></label>
          <label>Interested in<select value={f.productInterestId} onChange={(e) => setF({ ...f, productInterestId: e.target.value })}>
            <option value="">Not set</option>{products.data?.products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <div className="row"><button className="primary">Save details</button><button type="button" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}
    </section>
  );
}

function TasksCard({ detail, onChange }: { detail: LeadDetailResponse; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<'follow_up' | 'task'>('follow_up');
  const [due, setDue] = useState('');
  const flash = useFlash();

  async function add(e: FormEvent) {
    e.preventDefault();
    flash.clear();
    try {
      await api(`${ws}/leads/${detail.lead.id}/tasks`, { method: 'POST', body: { title, kind, dueAt: due ? localToIso(due) : null } });
      setTitle(''); setDue('');
      flash.ok(kind === 'follow_up' ? 'Follow-up scheduled.' : 'Task added.');
      onChange();
    } catch (e2) { flash.fail(e2); }
  }
  async function patch(t: Task, body: Record<string, unknown>, done: string) {
    flash.clear();
    try { await api(`${ws}/tasks/${t.id}`, { method: 'PATCH', body }); flash.ok(done); onChange(); } catch (e) { flash.fail(e); }
  }
  const open = detail.tasks.filter((t) => t.status === 'open');
  const closed = detail.tasks.filter((t) => t.status !== 'open');

  return (
    <section className="card">
      <h2>Follow-ups and tasks</h2>
      {flash.msg && <Notice kind={flash.msg.kind}>{flash.msg.text}</Notice>}
      {open.length === 0 ? <Empty>Nothing scheduled.</Empty> : (
        <ul className="list">{open.map((t) => (
          <li key={t.id}>
            <span>{t.title}<div className={`small ${t.overdue ? 'neg' : 'muted'}`}>{t.dueAt ? `${t.kind === 'follow_up' ? 'Follow-up' : 'Due'} ${fmtDateTime(t.dueAt)}${t.overdue ? ' (overdue)' : ''}` : 'No due date'}{t.reminderSentAt ? ' · reminder sent' : ''}</div></span>
            {can('write') && <span className="actions">
              <button onClick={() => patch(t, { status: 'done' }, 'Marked done.')}>Mark done</button>
              <button onClick={() => patch(t, { status: 'cancelled' }, 'Cancelled.')}>Cancel</button>
              {t.dueAt && <label className="inline-label small">Move to<input type="datetime-local" defaultValue={isoToLocal(t.dueAt)} onBlur={(e) => { if (e.target.value && e.target.value !== isoToLocal(t.dueAt!)) patch(t, { dueAt: localToIso(e.target.value) }, 'Rescheduled.'); }} /></label>}
            </span>}
          </li>
        ))}</ul>
      )}
      {closed.length > 0 && <p className="muted small">{closed.length} completed or cancelled.</p>}
      {can('write') && (
        <form className="form inline" onSubmit={add}>
          <label>What needs doing<input required value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} /></label>
          <label>Type<select value={kind} onChange={(e) => setKind(e.target.value as 'follow_up' | 'task')}><option value="follow_up">Follow-up (reminded when due)</option><option value="task">Task</option></select></label>
          <label>{kind === 'follow_up' ? 'Due (required)' : 'Due (optional)'}<input type="datetime-local" required={kind === 'follow_up'} value={due} onChange={(e) => setDue(e.target.value)} /></label>
          <button className="primary">Add</button>
        </form>
      )}
    </section>
  );
}

function NotesCard({ detail, onChange }: { detail: LeadDetailResponse; onChange: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const [body, setBody] = useState('');
  const flash = useFlash();
  async function add(e: FormEvent) {
    e.preventDefault();
    flash.clear();
    try { await api(`${ws}/leads/${detail.lead.id}/notes`, { method: 'POST', body: { body } }); setBody(''); flash.ok('Note added.'); onChange(); }
    catch (e2) { flash.fail(e2); }
  }
  return (
    <section className="card">
      <h2>Notes</h2>
      {flash.msg && <Notice kind={flash.msg.kind}>{flash.msg.text}</Notice>}
      {detail.notes.length === 0 ? <Empty>No notes yet.</Empty> : (
        <ul className="list notes">{detail.notes.map((n) => <li key={n.id}><span>{n.body}</span><span className="muted small">{n.author ?? 'System'} · {fmtDateTime(n.createdAt)}</span></li>)}</ul>
      )}
      {can('write') && (
        <form className="form" onSubmit={add}>
          <label>Add a note<textarea rows={3} required value={body} onChange={(e) => setBody(e.target.value)} maxLength={4000} /></label>
          <button className="primary">Save note</button>
        </form>
      )}
    </section>
  );
}
