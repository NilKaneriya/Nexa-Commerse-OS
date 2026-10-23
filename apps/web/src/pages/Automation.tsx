import { useEffect, useState } from 'react';
import { api } from '../api';
import { useAuth, useWs } from '../auth';
import type { Run } from '../types';
import { Async, Empty, fmtDate, Notice, useAsync } from '../ui';

interface WorkflowsResponse {
  engine: string;
  workflows: { key: string; name: string; description: string; trigger: string; manual: boolean }[];
  schedule: string;
  runs: Run[];
}

export function Automation() {
  const ws = useWs();
  const { can } = useAuth();
  const state = useAsync(() => api<WorkflowsResponse>(`${ws}/automation/workflows`), [ws]);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // While a run is in progress, refresh every 3 seconds so the result appears without clicking Refresh.
  const running = state.data?.runs.some((r) => r.status === 'running' || r.status === 'queued') ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(state.reload, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  /** The same idempotency key is reused for a retry, so a failed run is retried rather than duplicated. */
  async function run(key: string, idempotencyKey: string) {
    setBusy(idempotencyKey);
    setMsg(null);
    try {
      const out = await api<{ run: Run; reused: boolean }>(`${ws}/automation/workflows/${key}/run`, {
        method: 'POST', headers: { 'idempotency-key': idempotencyKey },
      });
      setMsg(out.run.status === 'failed'
        ? { kind: 'error', text: `Run failed: ${out.run.error}` }
        : { kind: 'success', text: 'Workflow started. This page updates automatically when it finishes.' });
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to start' });
    } finally {
      setBusy(null);
      state.reload();
    }
  }

  return (
    <>
      <div className="page-header"><div><h1>Automation centre</h1><p className="page-desc">Background jobs that run in n8n: what ran, what failed and what can be retried.</p></div><button onClick={state.reload}>Refresh</button></div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <Async state={state}>
        {(d) => (
          <>
            <p className="muted small"><strong>Schedule:</strong> {d.schedule}.</p>
            <p className="muted small">Workflows run in {d.engine}, which only orchestrates. Scoring and rules live in the API. Clients never get the workflow editor.</p>
            {d.workflows.map((w) => (
              <section className="card" key={w.key}>
                <div className="row between">
                  <div><h2>{w.name}</h2><p className="muted">{w.description}</p><p className="muted small">Trigger: {w.trigger}</p></div>
                  {!w.manual
                    ? <span className="muted small">Runs automatically</span>
                    : can('admin')
                      ? <button className="primary" disabled={busy !== null} onClick={() => run(w.key, crypto.randomUUID())}>Run now</button>
                      : <span className="muted small">Admin role required</span>}
                </div>
              </section>
            ))}
            <h2>Execution history</h2>
            {d.runs.length === 0 ? <Empty>No runs yet.</Empty> : (
              <div className="table-wrap"><table>
                <thead><tr><th>Started</th><th>Workflow</th><th>Status</th><th>Attempts</th><th>Result</th><th>Started by</th><th /></tr></thead>
                <tbody>{d.runs.map((r) => (
                  <tr key={r.id}>
                    <td>{fmtDate(r.startedAt)}</td><td>{r.workflowKey}</td>
                    <td><span className={`badge run-${r.status}`}>{r.status}</span></td>
                    <td>{r.attempts}</td>
                    <td>
                      {r.error && <div className="neg">{r.error}</div>}
                      {r.result && <div className="muted small">{r.workflowKey === 'follow-up-reminders'
                        ? `${r.result.reminded ?? 0} reminded, ${r.result.notifications ?? 0} notification(s)${r.result.errors?.length ? `, ${r.result.errors.length} failed` : ''}`
                        : r.workflowKey === 'ops-alerts'
                        ? `${r.result.notifications ?? 0} alert notification(s) for ${r.result.found ?? 0} item(s)${r.result.errors?.length ? `, ${r.result.errors.length} failed` : ''}`
                        : r.workflowKey === 'ops-daily-summary'
                        ? `Summary for ${r.result.date ?? 'today'} stored, ${r.result.notifications ?? 0} notification(s)`
                        : r.workflowKey === 'campaign-metrics'
                        ? `Simulated: ${r.result.campaigns ?? 0} campaign(s), ${r.result.rows ?? 0} day row(s), ${r.result.alertsCreated ?? 0} alert(s)${r.result.errors?.length ? `, ${r.result.errors.length} failed` : ''}`
                        : `${r.result.scored ?? 0} scored, ${r.result.skipped?.length ?? 0} skipped (no quote)${r.result.errors?.length ? `, ${r.result.errors.length} failed` : ''}`}</div>}
                    </td>
                    <td>{r.triggeredBy === 'schedule' ? 'Schedule' : r.triggeredBy.startsWith('user:') ? 'Manual' : r.triggeredBy}</td>
                    <td>{r.status === 'failed' && can('admin') && d.workflows.find((w) => w.key === r.workflowKey)?.manual && <button disabled={busy !== null} onClick={() => run(r.workflowKey, r.idempotencyKey)}>Retry</button>}</td>
                  </tr>
                ))}</tbody></table></div>
            )}
          </>
        )}
      </Async>
    </>
  );
}
