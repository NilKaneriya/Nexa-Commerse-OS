import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

// ---- empty and error states -----------------------------------------------------------------------------------------

export function EmptyState({ icon = 'info', title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <span className="empty-icon"><Icon name={icon} /></span>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action && <div style={{ marginTop: '.5rem' }}>{action}</div>}
    </div>
  );
}

export function ErrorPanel({ title = 'Something went wrong', children, onRetry }: { title?: string; children?: ReactNode; onRetry?: () => void }) {
  return (
    <div className="error-panel" role="alert">
      <Icon name="alert" />
      <div>
        <strong>{title}</strong>
        {children && <div>{children}</div>}
        {onRetry && <div style={{ marginTop: '.4rem' }}><button className="link" onClick={onRetry}>Try again</button></div>}
      </div>
    </div>
  );
}

// ---- skeletons ------------------------------------------------------------------------------------------------------

export const Skeleton = ({ className = '', style }: { className?: string; style?: React.CSSProperties }) => <span className={`skeleton ${className}`.trim()} style={style} aria-hidden="true" />;

/** A neutral loading shape that matches typical pages (title, tiles, table), so content does not jump when it arrives. */
export function PageSkeleton({ kpis = false, rows = 5 }: { kpis?: boolean; rows?: number }) {
  return (
    <div role="status" aria-live="polite" className="skeleton-stack">
      <span className="sr-only">Loading…</span>
      {kpis && <div className="sk-kpis">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="sk-block" />)}</div>}
      <div className="card"><div className="skeleton-stack">
        <Skeleton className="sk-title" />
        {Array.from({ length: rows }, (_, i) => <Skeleton key={i} className="sk-line" style={{ width: `${95 - (i % 3) * 12}%` }} />)}
      </div></div>
    </div>
  );
}

// ---- toasts ---------------------------------------------------------------------------------------------------------

export interface ToastInput { kind?: 'success' | 'error' | 'info'; title: string; message?: string }
interface ToastItem extends ToastInput { id: number; kind: 'success' | 'error' | 'info' }
const ToastCtx = createContext<((t: ToastInput) => void) | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setItems((l) => l.filter((t) => t.id !== id)), []);
  const push = useCallback((t: ToastInput) => {
    const id = ++seq.current;
    setItems((l) => [...l.slice(-3), { ...t, id, kind: t.kind ?? 'info' }]);
    window.setTimeout(() => dismiss(id), t.kind === 'error' ? 9000 : 5000);
  }, [dismiss]);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite" aria-relevant="additions">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
            <Icon name={t.kind === 'success' ? 'check' : t.kind === 'error' ? 'alert' : 'info'} />
            <div><div className="t-title">{t.title}</div>{t.message && <div className="t-msg">{t.message}</div>}</div>
            <button className="tb-btn" aria-label="Dismiss" onClick={() => dismiss(t.id)}><Icon name="x" className="icon-sm" /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast(): (t: ToastInput) => void {
  const c = useContext(ToastCtx);
  if (!c) throw new Error('useToast outside ToastProvider');
  return c;
}

/** Runs an async action with a busy flag so a button can show a spinner and ignore repeat clicks. */
export function useBusy(): [boolean, <T>(fn: () => Promise<T>) => Promise<T | undefined>] {
  const [busy, setBusy] = useState(false);
  const ref = useRef(false);
  const run = useCallback(async <T,>(fn: () => Promise<T>) => {
    if (ref.current) return undefined;
    ref.current = true; setBusy(true);
    try { return await fn(); } finally { ref.current = false; setBusy(false); }
  }, []);
  useEffect(() => () => { ref.current = false; }, []);
  return [busy, run];
}
