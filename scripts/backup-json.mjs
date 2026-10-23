// Exports every table to one JSON file as a safety copy before risky changes.
// This is a data safeguard for development, not a replacement for real database backups (planned for Phase 6).
//   node scripts/backup-json.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const root = path.resolve(import.meta.dirname, '..');
const env = Object.fromEntries(
  readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL ?? env.DATABASE_URL });
await client.connect();
try {
  const tables = (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1")).rows;
  const dump = { exportedAt: new Date().toISOString(), tables: {} };
  for (const { table_name } of tables) {
    dump.tables[table_name] = (await client.query(`SELECT * FROM "${table_name}"`)).rows;
  }
  mkdirSync(path.join(root, '.data/backups'), { recursive: true });
  const file = path.join(root, `.data/backups/nexa-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(dump, null, 2));
  console.log(`Backed up ${tables.length} tables to ${file}`);
  console.log(Object.entries(dump.tables).map(([t, r]) => `${t}: ${r.length}`).join(', '));
} finally {
  await client.end();
}
