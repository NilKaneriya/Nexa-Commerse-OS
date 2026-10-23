import { useState, type FormEvent } from 'react';
import { useAuth } from '../auth';
import { Icon, NexaMark, type IconName } from '../components/Icon';
import { Notice } from '../ui';

const JOURNEY: [IconName, string, string][] = [
  ['discover', 'Discover products', 'Rank opportunities by evidence, margin and competition.'],
  ['supplier', 'Validate suppliers', 'Record quotations and confirm landed cost.'],
  ['marketing', 'Approve and launch', 'Plan campaigns with approvals and spend limits.'],
  ['sales', 'Capture orders', 'Track stock, fulfilment and what actually sold.'],
];

export function Login() {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-page">
      <aside className="login-hero" aria-label="About Nexa Commerce OS">
        <div className="brand"><NexaMark size={36} /><span className="brand-name">Nexa<small>Commerce OS</small></span></div>
        <div>
          <h2>From product idea to a real order, in one place.</h2>
          <ul className="journey">
            {JOURNEY.map(([icon, title, text]) => (
              <li key={title}><span className="j-icon"><Icon name={icon} /></span><span><strong>{title}</strong><br />{text}</span></li>
            ))}
          </ul>
        </div>
        <p className="small">Figures are always labelled as real, estimated, simulated or demo.</p>
      </aside>
      <div className="login-wrap">
        <form className="login" onSubmit={submit}>
          <h1>Nexa Commerce OS</h1>
          <p className="muted">Sign in to your workspace</p>
          {error && <Notice kind="error">{error}</Notice>}
          <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" /></label>
          <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoComplete="current-password" /></label>
          <button type="submit" className="primary" disabled={busy} aria-busy={busy}>Sign in</button>
          <p className="muted small">Local demo: <code>owner@nexa.demo</code> (password is set by SEED_PASSWORD in your .env).</p>
        </form>
      </div>
    </div>
  );
}
