import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api, fmtDateTime } from '../api';
import { useAuth } from '../auth';
import type { Notification } from '../types';
import { Icon, NexaMark } from './Icon';
import { NAV, breadcrumbsFor, findNav, type NavGroup } from './nav';
import { notificationLink } from './notifications';

const LS_COLLAPSED = 'nexa.nav.collapsed';
const LS_GROUPS = 'nexa.nav.groups';
const read = <T,>(key: string, fallback: T): T => { try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
const write = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable: the choice lasts until reload */ } };

/** Lets a detail page replace the last breadcrumb with something meaningful, for example an order number. */
const CrumbCtx = createContext<(label: string | null) => void>(() => {});
export function useCrumbTail(label: string | null | undefined) {
  const set = useContext(CrumbCtx);
  useEffect(() => { if (label) set(label); return () => set(null); }, [label, set]);
}

/** Closes on an outside click or Escape, and gives the focus back to the button that opened it. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); wrap.current?.querySelector<HTMLElement>('button[aria-haspopup]')?.focus(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return { open, setOpen, close, wrap };
}

function NotificationBell() {
  const { workspace } = useAuth();
  const nav = useNavigate();
  const { open, setOpen, close, wrap } = usePopover();
  const [items, setItems] = useState<Notification[] | null>(null);
  const [error, setError] = useState(false);
  const base = workspace ? `/api/w/${workspace.id}` : '';
  const load = useCallback(() => {
    if (!base) return;
    api<{ notifications: Notification[] }>(`${base}/notifications`).then((r) => { setItems(r.notifications); setError(false); }, () => setError(true));
  }, [base]);
  useEffect(() => { load(); const t = window.setInterval(load, 120_000); return () => window.clearInterval(t); }, [load]);
  const unread = items?.filter((n) => !n.readAt).length ?? 0;

  async function go(n: Notification) {
    close();
    if (!n.readAt) api(`${base}/notifications/${n.id}/read`, { method: 'POST' }).then(load, () => {});
    const to = notificationLink(n);
    if (to) nav(to);
  }
  async function readAll() { await api(`${base}/notifications/read-all`, { method: 'POST' }).catch(() => {}); load(); }

  return (
    <div className="menu-wrap" ref={wrap}>
      <button className="tb-btn" aria-haspopup="true" aria-expanded={open} aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} onClick={() => { setOpen((o) => !o); if (!open) load(); }}>
        <Icon name="bell" />{unread > 0 && <span className="dot-count" aria-hidden="true">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="popover" role="region" aria-label="Notifications">
          <div className="popover-head"><span>Notifications</span><button className="link small" disabled={unread === 0} onClick={readAll}>Mark all read</button></div>
          <div className="popover-body">
            {error && <p className="muted small" style={{ padding: '1rem' }}>Notifications could not be loaded.</p>}
            {!error && items && items.length === 0 && <p className="muted small" style={{ padding: '1rem' }}>No notifications. Alerts about stock, shipments, approvals and follow-ups appear here.</p>}
            {items?.slice(0, 12).map((n) => (
              <button key={n.id} className={`menu-item note${n.readAt ? '' : ' unread'}`} onClick={() => go(n)}>
                <span className="n-title">{n.title}</span>
                {n.body && <span className="n-body">{n.body}</span>}
                <span className="n-body">{fmtDateTime(n.createdAt)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function UserMenu() {
  const { me, workspace, logout } = useAuth();
  const { open, setOpen, close, wrap } = usePopover();
  if (!me || !workspace) return null;
  const initials = me.user.displayName.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  return (
    <div className="menu-wrap" ref={wrap}>
      <button className="user-btn" aria-haspopup="true" aria-expanded={open} aria-label={`Account menu for ${me.user.displayName}`} onClick={() => setOpen((o) => !o)}>
        <span className="avatar" aria-hidden="true">{initials}</span><span className="u-name">{me.user.displayName}</span><Icon name="chevronDown" className="icon-sm" />
      </button>
      {open && (
        <div className="popover" style={{ width: 260 }} role="menu">
          <div className="user-meta">
            <div>{me.user.displayName}</div>
            <div className="muted small">{me.user.email}</div>
            <div className="muted small">{workspace.name} · {workspace.role}</div>
          </div>
          <Link className="menu-item" role="menuitem" to="/settings" onClick={close}><Icon name="settings" className="icon-sm" /> Workspace settings</Link>
          <Link className="menu-item" role="menuitem" to="/integrations" onClick={close}><Icon name="plug" className="icon-sm" /> Integrations</Link>
          <button className="menu-item" role="menuitem" onClick={() => { close(); logout(); }}><Icon name="logout" className="icon-sm" /> Sign out</button>
        </div>
      )}
    </div>
  );
}

function Sidebar({ collapsed, setCollapsed, pathname }: { collapsed: boolean; setCollapsed: (v: boolean) => void; pathname: string }) {
  const { workspace, me, switchWorkspace } = useAuth();
  const active = findNav(pathname);
  const [open, setOpen] = useState<Record<string, boolean>>(() => read('nexa.nav.groups', {}));
  // Only the group you are working in is open by default, so every area stays visible without scrolling. Your own choice is remembered.
  const isOpen = (g: NavGroup) => open[g.key] ?? g.key === active?.group.key;
  const toggle = (g: NavGroup) => setOpen((o) => { const next = { ...o, [g.key]: !isOpen(g) }; write(LS_GROUPS, next); return next; });
  // Opening a page always reveals its own group.
  useEffect(() => { if (active && open[active.group.key] === false) setOpen((o) => { const next = { ...o }; delete next[active.group.key]; return next; }); }, [active?.group.key]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <aside className="sidebar" id="primary-nav" aria-label="Primary">
      <div className="sidebar-head">
        <Link className="brand" to="/" aria-label="Nexa Commerce OS home"><NexaMark /><span className="brand-name">Nexa<small>Commerce OS</small></span></Link>
        <button className="nav-collapse" onClick={() => { setCollapsed(!collapsed); write(LS_COLLAPSED, !collapsed); }} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-pressed={collapsed} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
          <Icon name={collapsed ? 'expand' : 'collapse'} />
        </button>
      </div>
      {workspace && me && (
        <div className="ws-card">
          <small>Workspace</small>
          {me.workspaces.length > 1
            ? <select aria-label="Switch workspace" value={workspace.id} onChange={(e) => switchWorkspace(e.target.value)}>{me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
            : <div className="ws-name">{workspace.name}</div>}
        </div>
      )}
      <nav className="nav-scroll" aria-label="Main">
        {NAV.map((g) => {
          if (g.items.length === 1) {
            const item = g.items[0]!;
            const isActive = active?.item.to === item.to;
            return (
              <div className="nav-group" key={g.key}>
                <Link className={`nav-link solo${isActive ? ' active' : ''}`} to={item.to} aria-current={isActive ? 'page' : undefined} title={g.label}>
                  <Icon name={g.icon} /><span className="nav-label">{g.label}</span>
                </Link>
              </div>
            );
          }
          const groupActive = active?.group.key === g.key;
          return (
            <div className="nav-group" key={g.key}>
              <button className="nav-group-title expanded-only" aria-expanded={isOpen(g)} aria-controls={`grp-${g.key}`} onClick={() => toggle(g)}>
                <Icon name={g.icon} /><span className="nav-label">{g.label}</span><Icon name="chevronDown" className="chev icon-sm" />
              </button>
              <Link className={`collapsed-link${groupActive ? ' active' : ''}`} to={g.items[0]!.to} aria-label={g.label} title={g.label}><Icon name={g.icon} /></Link>
              <div className="nav-items" id={`grp-${g.key}`} data-open={isOpen(g)}>
                <div {...(isOpen(g) ? {} : { inert: true })}>
                  <ul>
                    {g.items.map((item) => {
                      const isActive = active?.item.to === item.to;
                      return <li key={item.to}><Link className={`nav-link${isActive ? ' active' : ''}`} to={item.to} aria-current={isActive ? 'page' : undefined}><span className="nav-label">{item.label}</span></Link></li>;
                    })}
                  </ul>
                </div>
              </div>
            </div>
          );
        })}
      </nav>
      <div className="sidebar-foot">Data labelled <strong>Simulated</strong> or <strong>Demo</strong> is never real.</div>
    </aside>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const [collapsed, setCollapsed] = useState<boolean>(() => read(LS_COLLAPSED, false));
  const [navOpen, setNavOpen] = useState(false);
  const [tail, setTail] = useState<string | null>(null);
  const main = useRef<HTMLElement>(null);
  const lastPath = useRef<string | null>(null);

  // A new page: close the mobile menu, scroll to the top, and move focus to the content for keyboard and screen reader users.
  useEffect(() => {
    // Runs once per real navigation (not on first load, and not twice under React StrictMode).
    if (lastPath.current === pathname) return;
    const firstLoad = lastPath.current === null;
    lastPath.current = pathname;
    setNavOpen(false);
    window.scrollTo(0, 0);
    if (!firstLoad) main.current?.focus({ preventScroll: true });
  }, [pathname]);
  useEffect(() => {
    document.body.classList.toggle('nav-lock', navOpen);
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); document.body.classList.remove('nav-lock'); };
  }, [navOpen]);

  const crumbs = breadcrumbsFor(pathname, tail);
  return (
    <CrumbCtx.Provider value={setTail}>
      <div className={`app${collapsed ? ' collapsed' : ''}`} data-nav-open={navOpen}>
        <a className="skip-link" href="#content">Skip to content</a>
        <Sidebar collapsed={collapsed} setCollapsed={setCollapsed} pathname={pathname} />
        {navOpen && <div className="scrim" style={{ zIndex: 55 }} onClick={() => setNavOpen(false)} aria-hidden="true" />}
        <div className="main">
          <div className="topbar">
            <button className="tb-btn menu-btn" aria-label={navOpen ? 'Close navigation' : 'Open navigation'} aria-expanded={navOpen} aria-controls="primary-nav" onClick={() => setNavOpen((o) => !o)}><Icon name={navOpen ? 'x' : 'menu'} /></button>
            <nav className="crumbs" aria-label="Breadcrumb">
              <ol>{crumbs.map((c, i) => (
                <li key={`${c.label}-${i}`} aria-current={i === crumbs.length - 1 ? 'page' : undefined}>{c.to && i < crumbs.length - 1 ? <Link to={c.to}>{c.label}</Link> : c.label}</li>
              ))}</ol>
            </nav>
            <span className="spacer" />
            <NotificationBell />
            <UserMenu />
          </div>
          <main className="content" id="content" tabIndex={-1} ref={main}>
            <div key={pathname} className="page-enter">{children}</div>
          </main>
        </div>
      </div>
    </CrumbCtx.Provider>
  );
}
