import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errMessage, fmtDateTime } from '../api';
import { useAuth, useWs } from '../auth';
import type { Task } from '../types';
import { Async, Empty, Notice, useAsync } from '../ui';

export function FollowUps() {
  const ws = useWs();
  const { can } = useAuth();
  const [status, setStatus] = useState<'open' | 'done'>('open');
  const [mine, setMine] = useState(false);
  const state = useAsync(() => api<{ tasks: Task[] }>(`${ws}/tasks?status=${status}&assignee=${mine ? 'me' : 'all'}`), [ws, status, mine]);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  async function patch(t: Task, body: Record<string, unknown>, ok: string) {
    setMsg(null);
    try { await api(`${ws}/tasks/${t.id}`, { method: 'PATCH', body }); setMsg({ kind: 'success', text: ok }); state.reload(); }
    catch (e) { setMsg({ kind: 'error', text: errMessage(e) }); }
  }

  return (
    <>
      <div className="page-header">
        <div><h1>Follow-ups</h1><p className="page-desc">Calls and messages you promised, by due date and owner.</p></div>
        <div className="row wrap">
          <label className="inline-label">Show
            <select value={status} onChange={(e) => setStatus(e.target.value as 'open' | 'done')}><option value="open">Open</option><option value="done">Completed</option></select></label>
          <label className="inline-label"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Only mine</label>
        </div>
      </div>
      <p className="muted small">When a follow-up becomes due, an automatic reminder (checked every 15 minutes) appears on your Overview. Each follow-up is reminded once.</p>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <Async state={state}>
        {({ tasks }) => tasks.length === 0 ? <Empty>{status === 'open' ? 'Nothing is waiting. Schedule follow-ups from a lead.' : 'No completed follow-ups yet.'}</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Due</th><th>What</th><th>Lead</th><th>Owner</th><th>Reminder</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{tasks.map((t) => (
              <tr key={t.id}>
                <td className={t.overdue ? 'neg' : ''}>{t.dueAt ? fmtDateTime(t.dueAt) : 'No date'}{t.overdue && <div className="small">Overdue</div>}</td>
                <td>{t.title}<div className="muted small">{t.kind === 'follow_up' ? 'Follow-up' : 'Task'}</div></td>
                <td><Link to={`/leads/${t.leadId}`}>{t.leadName}</Link></td>
                <td>{t.assignedName ?? <span className="muted">Unassigned</span>}</td>
                <td>{t.reminderSentAt ? 'Sent' : <span className="muted">Not yet</span>}</td>
                <td className="actions">{can('write') && t.status === 'open' && <>
                  <button onClick={() => patch(t, { status: 'done' }, 'Marked done.')}>Mark done</button>
                  <button onClick={() => patch(t, { status: 'cancelled' }, 'Cancelled.')}>Cancel</button>
                </>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Async>
    </>
  );
}
