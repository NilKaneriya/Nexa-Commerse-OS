import { loginRequest } from '@nexa/shared';
import { verifyPassword } from '../auth/password.js';
import { HttpError, unauthorized } from '../errors.js';
import type { RouteContext } from '../app.js';

const MAX_FAILS = 5;
const WINDOW_MS = 15 * 60_000;
// In-memory limiter: fine for one API process. Move to Redis/Postgres when scaling out (Phase 6).
const fails = new Map<string, { n: number; first: number }>();

function throttled(key: string): boolean {
  const e = fails.get(key);
  if (!e) return false;
  if (Date.now() - e.first > WINDOW_MS) { fails.delete(key); return false; }
  return e.n >= MAX_FAILS;
}
function recordFail(key: string): void {
  const e = fails.get(key);
  if (!e || Date.now() - e.first > WINDOW_MS) fails.set(key, { n: 1, first: Date.now() });
  else e.n += 1;
}

// A real hash so unknown-email logins cost the same time as wrong-password logins.
const DUMMY_HASH = 'scrypt$00000000000000000000000000000000$' + '00'.repeat(64);

export function registerAuthRoutes({ app, deps: { db } }: RouteContext): void {
  app.post('/api/auth/login', async (req, reply) => {
    const body = loginRequest.parse(req.body);
    const key = `${req.ip}|${body.email.toLowerCase()}`;
    if (throttled(key)) throw new HttpError(429, 'Too many failed attempts. Try again later.', 'rate_limited');

    const { rows } = await db.query<{ id: string; password_hash: string; display_name: string; is_active: boolean }>(
      'SELECT id, password_hash, display_name, is_active FROM users WHERE lower(email) = lower($1)', [body.email]);
    const user = rows[0];
    const ok = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !user.is_active || !ok) {
      recordFail(key);
      throw unauthorized('Invalid email or password');
    }
    fails.delete(key);
    const token = app.jwt.sign({ sub: user.id });
    return reply.send({ token, user: { id: user.id, email: body.email, displayName: user.display_name } });
  });

  app.get('/api/me', async (req) => {
    try { await req.jwtVerify(); } catch { throw unauthorized(); }
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.display_name, w.id AS ws_id, w.name AS ws_name, w.slug, m.role
       FROM users u LEFT JOIN memberships m ON m.user_id = u.id LEFT JOIN workspaces w ON w.id = m.workspace_id
       WHERE u.id = $1 AND u.is_active ORDER BY w.name`, [req.user.sub]);
    if (!rows[0]) throw unauthorized();
    return {
      user: { id: rows[0].id as string, email: rows[0].email as string, displayName: rows[0].display_name as string },
      workspaces: rows.filter((r) => r.ws_id).map((r) => ({ id: r.ws_id as string, name: r.ws_name as string, slug: r.slug as string, role: r.role as string })),
    };
  });
}
