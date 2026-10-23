const TOKEN_KEY = 'nexa.token';

export const tokenStore = {
  get(): string | null {
    try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
  },
  set(t: string): void {
    try { localStorage.setItem(TOKEN_KEY, t); } catch { /* storage unavailable: session lasts until reload */ }
  },
  clear(): void {
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  },
};

let memoryToken: string | null = null;
export const setToken = (t: string | null) => {
  memoryToken = t;
  if (t) tokenStore.set(t); else tokenStore.clear();
};
export const currentToken = () => memoryToken ?? tokenStore.get();

export class ApiError extends Error {
  constructor(public status: number, message: string, public issues?: { path: string; message: string }[], public body?: unknown) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

export async function api<T>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const token = currentToken();
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the API. Is it running on port 4000?');
  }
  if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized();
  const data = (await res.json().catch(() => ({}))) as { message?: string; issues?: { path: string; message: string }[] };
  if (!res.ok) throw new ApiError(res.status, data.message ?? `Request failed (${res.status})`, data.issues, data);
  return data as T;
}

export const money = (n: number | null | undefined): string => (n === null || n === undefined ? 'n/a' : `AED ${n.toFixed(2)}`);
export const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

/** One readable line for an error, including per-field validation messages. */
export const errMessage = (e: unknown): string =>
  e instanceof ApiError ? [e.message, ...(e.issues ?? []).map((i) => `${i.path}: ${i.message}`)].join(' · ') : e instanceof Error ? e.message : 'Something went wrong';

export const fmtDateTime = (s: string | null | undefined): string =>
  s ? new Date(s).toLocaleString('en-AE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Dubai' }) : '';

/** <input type="datetime-local"> value (local time) to an ISO string, and back. */
export const localToIso = (v: string): string => new Date(v).toISOString();
export const isoToLocal = (s: string): string => {
  const d = new Date(s);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** "3 days ago" style age for evidence freshness. Returns null when the date is unknown, so nothing is invented. */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 48) return `${h} h ago`;
  const d = Math.round(h / 24); if (d < 60) return `${d} days ago`;
  return `${Math.round(d / 30)} months ago`;
}
