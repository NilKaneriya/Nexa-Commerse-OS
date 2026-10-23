import { useState } from 'react';
import { api, errMessage, fmtDateTime, timeAgo } from '../api';
import { useAuth, useWs } from '../auth';
import { Icon } from '../components/Icon';
import { useBusy, useToast } from '../components/Feedback';
import { PageHeader, SourceTag, StatusPill, type Tone } from '../components/Primitives';
import type { IntegrationInfo, IntegrationTestResult } from '../types';
import { Async, useAsync } from '../ui';

const STATUS: Record<IntegrationInfo['status'], { label: string; tone: Tone }> = {
  connected: { label: 'Connected', tone: 'ok' }, demo: { label: 'Demo mode', tone: 'warn' }, not_configured: { label: 'Not configured', tone: 'muted' }, error: { label: 'Error', tone: 'danger' },
};

export function Integrations() {
  const ws = useWs();
  const state = useAsync(() => api<{ integrations: IntegrationInfo[] }>(`${ws}/integrations`), [ws]);
  return (
    <>
      <PageHeader
        title="Integrations"
        description="The services Nexa connects to, whether each one is really connected, and what is still needed. A provider is never shown as connected unless it is."
        actions={<button onClick={state.reload}><Icon name="refresh" className="icon-sm" /> Refresh status</button>}
      />
      <Async state={state}>
        {({ integrations }) => {
          const count = (s: IntegrationInfo['status']) => integrations.filter((i) => i.status === s).length;
          return (
            <>
              <div className="kpi-grid">
                <div className="kpi"><div className="kpi-label">Connected</div><div className="kpi-value">{count('connected')}</div><div className="kpi-hint">Live and healthy</div></div>
                <div className="kpi"><div className="kpi-label">Demo mode <SourceTag kind="simulated" /></div><div className="kpi-value">{count('demo')}</div><div className="kpi-hint">Simulated, nothing real happens</div></div>
                <div className="kpi"><div className="kpi-label">Not configured</div><div className="kpi-value">{count('not_configured')}</div><div className="kpi-hint">Credentials missing</div></div>
                <div className="kpi"><div className="kpi-label">Errors</div><div className={`kpi-value${count('error') ? ' bad' : ''}`}>{count('error')}</div><div className="kpi-hint">Need attention</div></div>
              </div>
              <div className="grid-3">{integrations.map((i) => <IntegrationCard key={i.provider} info={i} onTested={state.reload} />)}</div>
              <p className="muted small">Credentials are never shown here, only their names. They are added by an administrator in the server environment and are never sent to the browser.</p>
            </>
          );
        }}
      </Async>
    </>
  );
}

function IntegrationCard({ info: i, onTested }: { info: IntegrationInfo; onTested: () => void }) {
  const ws = useWs();
  const { can } = useAuth();
  const toast = useToast();
  const [busy, run] = useBusy();
  const [result, setResult] = useState<IntegrationTestResult | null>(null);
  const st = STATUS[i.status];

  const test = () => run(async () => {
    try {
      const r = await api<IntegrationTestResult>(`${ws}/integrations/${i.provider}/test`, { method: 'POST' });
      setResult(r);
      toast({ kind: r.ok ? 'success' : 'info', title: `${i.label}: ${r.ok ? 'connection works' : 'not connected'}`, message: r.message });
      onTested();
    } catch (e) { toast({ kind: 'error', title: `${i.label}: test failed`, message: errMessage(e) }); }
  });

  return (
    <article className="card integration" aria-label={i.label}>
      <div className="row between wrap">
        <h2 style={{ margin: 0 }}>{i.label}</h2>
        <StatusPill tone={st.tone}>{st.label}</StatusPill>
      </div>
      <p className="muted" style={{ margin: '.25rem 0 .75rem' }}>{i.purpose}</p>
      {i.demo && <p className="small"><SourceTag kind="simulated" label="Demo mode" /> Results from this provider are simulated. {!i.liveEnabledInThisBuild && 'A live connection is not enabled in this version, even with credentials.'}</p>}
      <dl className="facts small">
        <dt>Last success</dt><dd>{i.lastSuccessAt ? <>{fmtDateTime(i.lastSuccessAt)} ({timeAgo(i.lastSuccessAt)}){i.demo && <> <SourceTag kind="simulated" label="Simulated job" /></>}</> : 'none recorded'}</dd>
        <dt>Last error</dt><dd>{i.lastError ? <span className="neg">{i.lastError}{i.lastErrorAt ? ` (${timeAgo(i.lastErrorAt)})` : ''}</span> : 'none'}</dd>
        {i.retry && <><dt>Retries</dt><dd>{i.retry}</dd></>}
        {i.requiredPermissions.length > 0 && <><dt>Permissions</dt><dd>{i.requiredPermissions.join(', ')}</dd></>}
      </dl>
      {i.capabilities.length > 0 && <><h3>Capabilities</h3><ul className="small" style={{ margin: 0, paddingLeft: '1.1rem' }}>{i.capabilities.map((c) => <li key={c}>{c}</li>)}</ul></>}
      {i.missingCredentials.length > 0 && (
        <>
          <h3>Still needed</h3>
          <ul className="small" style={{ margin: 0, paddingLeft: '1.1rem' }}>
            {i.requiredCredentials.filter((c) => i.missingCredentials.includes(c.env)).map((c) => <li key={c.env}><code>{c.env}</code>: {c.what}</li>)}
          </ul>
        </>
      )}
      <p className="muted small">{i.instructions}</p>
      {result && <div className={`notice ${result.ok ? 'success' : 'info'}`} role="status">{result.message} <span className="muted small">({fmtDateTime(result.testedAt)})</span></div>}
      <div className="row">
        {i.canTest && can('admin')
          ? <button disabled={busy} aria-busy={busy} onClick={test}><Icon name="plug" className="icon-sm" /> Test connection</button>
          : <span className="muted small">{i.canTest ? 'Testing needs an admin or owner.' : 'No connection test for this provider.'}</span>}
      </div>
    </article>
  );
}
