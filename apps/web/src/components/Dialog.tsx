import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const EXIT_MS = 160;

let openCount = 0;
/** While a dialog is open the page behind it cannot be reached with the mouse, keyboard or a screen reader. */
function lockBackground(lock: boolean) {
  const root = document.getElementById('root');
  openCount += lock ? 1 : -1;
  if (root) (root as HTMLElement & { inert: boolean }).inert = openCount > 0;
  document.body.style.overflow = openCount > 0 ? 'hidden' : '';
}

/** Keeps a component mounted for a moment after `open` turns false so it can fade out. */
function useExit(open: boolean): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) { setMounted(true); return; }
    const t = window.setTimeout(() => setMounted(false), EXIT_MS);
    return () => window.clearTimeout(t);
  }, [open]);
  return { mounted: open || mounted, closing: !open && mounted };
}

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** Dialog (centred) or Drawer (slides in from the right). */
  variant?: 'dialog' | 'drawer';
  testId?: string;
}

function Modal({ open, onClose, title, description, children, footer, wide, variant = 'dialog', testId }: ModalProps) {
  const { mounted, closing } = useExit(open);
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    lockBackground(true);
    const node = ref.current;
    const items = () => (node ? [...node.querySelectorAll<HTMLElement>(FOCUSABLE)] : []);
    const first = node?.querySelector<HTMLElement>('[data-autofocus]') ?? items()[0] ?? node;
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCloseRef.current(); return; }
      if (e.key !== 'Tab' || !node) return;
      const list = items();
      if (list.length === 0) { e.preventDefault(); return; }
      const firstEl = list[0]!, lastEl = list[list.length - 1]!;
      if (e.shiftKey && (document.activeElement === firstEl || !node.contains(document.activeElement))) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      lockBackground(false);
      previous?.focus?.();
    };
  }, [open]);

  if (!mounted) return null;
  const state = closing ? 'closing' : 'open';
  return createPortal(
    <>
      <div className="scrim" data-state={state} onClick={() => onClose()} aria-hidden="true" />
      <div
        ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={description ? descId : undefined}
        className={`${variant}${wide ? ' wide' : ''}`} data-state={state} data-testid={testId} tabIndex={-1}
      >
        <div className="dlg-head">
          <div>
            <h2 id={titleId}>{title}</h2>
            {description && <p id={descId} className="muted" style={{ margin: '.25rem 0 0' }}>{description}</p>}
          </div>
          <button className="tb-btn" onClick={() => onClose()} aria-label="Close"><Icon name="x" /></button>
        </div>
        <div className="dlg-body">{children}</div>
        {footer && <div className="dlg-foot">{footer}</div>}
      </div>
    </>,
    document.body,
  );
}

export const Dialog = (p: Omit<ModalProps, 'variant'>) => <Modal {...p} variant="dialog" />;
export const Drawer = (p: Omit<ModalProps, 'variant'>) => <Modal {...p} variant="drawer" />;

// ---- confirmation ---------------------------------------------------------------------------------------------------

export interface ConfirmOptions {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** danger puts the focus on Cancel and colours the confirm button as a warning. */
  tone?: 'default' | 'danger';
}
type Confirm = (o: ConfirmOptions) => Promise<boolean>;
const ConfirmCtx = createContext<Confirm | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ opts: ConfirmOptions; resolve: (v: boolean) => void } | null>(null);
  const [open, setOpen] = useState(false);
  const confirm = useCallback<Confirm>((opts) => new Promise<boolean>((resolve) => { setState({ opts, resolve }); setOpen(true); }), []);
  const settle = (v: boolean) => { setOpen(false); state?.resolve(v); };
  const o = state?.opts;
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      <Dialog
        open={open && !!o} onClose={() => settle(false)} title={o?.title ?? ''} testId="confirm-dialog"
        footer={<>
          <button data-autofocus={o?.tone === 'danger' ? '' : undefined} onClick={() => settle(false)}>{o?.cancelLabel ?? 'Cancel'}</button>
          <button data-testid="confirm-accept" data-autofocus={o?.tone === 'danger' ? undefined : ''} className={o?.tone === 'danger' ? 'danger' : 'primary'} onClick={() => settle(true)}>{o?.confirmLabel ?? 'Confirm'}</button>
        </>}
      >
        <p style={{ margin: 0 }}>{o?.message}</p>
      </Dialog>
    </ConfirmCtx.Provider>
  );
}

export function useConfirm(): Confirm {
  const c = useContext(ConfirmCtx);
  if (!c) throw new Error('useConfirm outside ConfirmProvider');
  return c;
}
