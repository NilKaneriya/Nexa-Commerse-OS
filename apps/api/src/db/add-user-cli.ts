// Development helper: create a user (or change their role) in a workspace, to test roles by hand.
//   npm run db:add-user -- ops@nexa.demo operator nexa-demo-store
// The password is SEED_PASSWORD from .env. Refuses to run in production.
import { roleSchema } from '@nexa/shared';
import { hashPassword } from '../auth/password.js';
import { loadConfig } from '../config.js';
import { createPool } from './pool.js';

const config = loadConfig();
if (config.NODE_ENV === 'production') {
  console.error('Refusing to create test users in production.');
  process.exit(1);
}
const [email, roleArg, slug = 'nexa-demo-store'] = process.argv.slice(2);
const role = roleSchema.safeParse(roleArg);
if (!email || !email.includes('@') || !role.success) {
  console.error('Usage: npm run db:add-user -- <email> <owner|admin|operator|viewer> [workspace-slug]');
  process.exit(1);
}
const password = process.env.SEED_PASSWORD ?? 'ChangeMe-Demo-123';
const db = createPool(config.DATABASE_URL);
try {
  const ws = (await db.query<{ id: string }>('SELECT id FROM workspaces WHERE slug = $1', [slug])).rows[0];
  if (!ws) { console.error(`No workspace with slug "${slug}".`); process.exit(1); }
  const user = (await db.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) ON CONFLICT ((lower(email))) DO UPDATE SET email = users.email RETURNING id`,
    [email, await hashPassword(password), email.split('@')[0]])).rows[0]!;
  await db.query(
    `INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [ws.id, user.id, role.data]);
  console.log(`${email} is now ${role.data} in "${slug}". Sign in with the SEED_PASSWORD (dev only).`);
} finally {
  await db.end();
}
