import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, currentToken, setToken, setUnauthorizedHandler } from './api';
import type { Me, Role } from './types';

interface AuthCtx {
  me: Me | null;
  workspace: Me['workspaces'][number] | null;
  role: Role | null;
  can: (p: 'write' | 'admin') => boolean;
  /** Switch to another workspace the user belongs to. Every page reloads its data for the new workspace. */
  switchWorkspace: (id: string) => void;
  ready: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
}

const Ctx = createContext<AuthCtx | null>(null);
const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3, owner: 4 };

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<string | null>(() => { try { return localStorage.getItem('nexa.workspace'); } catch { return null; } });

  const logout = () => { setToken(null); setMe(null); };

  useEffect(() => {
    setUnauthorizedHandler(logout);
    if (!currentToken()) { setReady(true); return; }
    api<Me>('/api/me').then(setMe).catch(() => setToken(null)).finally(() => setReady(true));
  }, []);

  const value = useMemo<AuthCtx>(() => {
    const workspace = me?.workspaces.find((w) => w.id === selected) ?? me?.workspaces[0] ?? null;
    const role = workspace?.role ?? null;
    return {
      me, workspace, role, ready, logout,
      switchWorkspace(id) { setSelected(id); try { localStorage.setItem('nexa.workspace', id); } catch { /* ignore */ } },
      can: (p) => role !== null && RANK[role] >= (p === 'write' ? 2 : 3),
      async login(email, password) {
        const r = await api<{ token: string }>('/api/auth/login', { method: 'POST', body: { email, password } });
        setToken(r.token);
        setMe(await api<Me>('/api/me'));
      },
    };
  }, [me, ready, selected]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth outside AuthProvider');
  return c;
}

/** Base path for workspace-scoped API calls. */
export function useWs(): string {
  const { workspace } = useAuth();
  if (!workspace) throw new Error('No workspace');
  return `/api/w/${workspace.id}`;
}
