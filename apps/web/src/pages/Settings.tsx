import { api } from '../api';
import { useWs } from '../auth';
import type { Settings } from '../types';
import { Async, DemoBadge, useAsync } from '../ui';

export function SettingsPage() {
  const ws = useWs();
  const state = useAsync(() => api<Settings>(`${ws}/settings`), [ws]);
  return (
    <>
      <div className="page-header"><div><h1>Settings</h1><p className="page-desc">Business profile, members and roles for this workspace.</p></div></div>
      <Async state={state}>
        {(s) => (
          <>
            <section className="card">
              <h2>Business profile</h2>
              <table className="kv"><tbody>
                <tr><td>Name</td><td>{s.workspace.name}</td></tr>
                <tr><td>Slug</td><td>{s.workspace.slug}</td></tr>
                <tr><td>Currency</td><td>{s.workspace.currency}</td></tr>
                <tr><td>Time zone</td><td>{s.workspace.timezone}</td></tr>
                <tr><td>Your role</td><td>{s.yourRole}</td></tr>
              </tbody></table>
              <p className="muted small">Editing the profile and inviting members arrive in a later phase; this page is read-only for now.</p>
            </section>
            <section className="card">
              <h2>Members</h2>
              <table><thead><tr><th>Name</th><th>Email</th><th>Role</th></tr></thead>
                <tbody>{s.members.map((m) => <tr key={m.id}><td>{m.displayName}</td><td>{m.email}</td><td>{m.role}</td></tr>)}</tbody></table>
            </section>
            <section className="card">
              <h2>Integrations</h2>
              <table><thead><tr><th>Provider</th><th>Mode</th><th>Notes</th></tr></thead>
                <tbody>{s.integrations.map((i) => <tr key={i.provider}><td>{i.provider}</td><td><DemoBadge mode={i.mode} /></td><td>{i.details.note}</td></tr>)}</tbody></table>
            </section>
          </>
        )}
      </Async>
    </>
  );
}
