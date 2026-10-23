// Runs the project-local n8n Community Edition, imports our workflow definitions, and reads its execution log.
// n8n is for INTERNAL use only. Clients must never get the editor (see docs/LICENSING.md).
//
//   node scripts/n8n.mjs start        start n8n in the foreground
//   node scripts/n8n.mjs import       import + publish workflows and the scheduler credential (n8n must be stopped)
//   node scripts/n8n.mjs executions   print recent executions from n8n's own database (read-only)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const bin = path.join(root, 'tools/n8n/node_modules/n8n/bin/n8n');
const userFolder = path.join(root, '.data/n8n');
const workflowsDir = path.join(root, 'automation/n8n/workflows');
const tmpDir = path.join(root, '.data/n8n-import-tmp');
const port = Number(process.env.N8N_PORT ?? 5678);

if (!existsSync(bin)) {
  console.error('n8n is not installed. Run: cd tools\\n8n; npm install n8n');
  process.exit(1);
}

function readEnvFile() {
  const file = path.join(root, '.env');
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
  );
}
const dotenv = readEnvFile();
const setting = (k) => process.env[k] ?? dotenv[k];

const env = {
  ...process.env,
  N8N_USER_FOLDER: userFolder,
  N8N_PORT: String(port),
  N8N_HOST: 'localhost',
  N8N_DIAGNOSTICS_ENABLED: 'false',
  N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
  N8N_PERSONALIZATION_ENABLED: 'false',
  N8N_RUNNERS_ENABLED: 'true',
  N8N_SECURE_COOKIE: 'false', // local http only
  GENERIC_TIMEZONE: 'Asia/Dubai',
};

const run = (args) => spawnSync(process.execPath, [bin, ...args], { env, stdio: 'inherit' });

const portInUse = () => new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1' });
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

const cmd = process.argv[2];

if (cmd === 'start') {
  const child = spawn(process.execPath, [bin, 'start'], { env, stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
  process.on('SIGINT', () => child.kill('SIGINT'));
} else if (cmd === 'import') {
  if (await portInUse()) {
    console.error(`n8n is running on port ${port}. Stop it first (npm run services:stop), then import, then start it again.`);
    process.exit(1);
  }
  const schedulerKey = setting('N8N_SCHEDULER_KEY');
  if (!schedulerKey || schedulerKey.length < 24) {
    console.error('N8N_SCHEDULER_KEY is missing or too short in .env');
    process.exit(1);
  }
  const apiUrl = setting('API_PUBLIC_URL') ?? 'http://127.0.0.1:4000';
  const cronOverride = process.env.N8N_SCHEDULE_CRON; // testing only; the committed workflow stays at 06:00

  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  try {
    // The credential is generated from .env at import time so no secret lives in the repository.
    const credFile = path.join(tmpDir, 'credentials.json');
    writeFileSync(credFile, JSON.stringify([{
      id: 'nexaSchedulerKey01', name: 'Nexa scheduler key', type: 'httpHeaderAuth',
      data: { name: 'x-scheduler-key', value: schedulerKey },
    }]));
    let r = run(['import:credentials', `--input=${credFile}`]);
    if (r.status !== 0) process.exit(r.status ?? 1);

    for (const file of readdirSync(workflowsDir).filter((f) => f.endsWith('.json'))) {
      let text = readFileSync(path.join(workflowsDir, file), 'utf8').replaceAll('http://127.0.0.1:4000', apiUrl);
      const wf = JSON.parse(text);
      const scheduleNodes = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.scheduleTrigger');
      if (cronOverride && scheduleNodes.length) {
        for (const node of scheduleNodes) node.parameters.rule.interval[0].expression = cronOverride;
        console.log(`NOTE: ${file} imported with test cron "${cronOverride}". Re-import without N8N_SCHEDULE_CRON to restore the normal schedules (06:00 daily and every 15 minutes).`);
      }
      const out = path.join(tmpDir, file);
      writeFileSync(out, JSON.stringify(wf));
      r = run(['import:workflow', `--input=${out}`]);
      if (r.status !== 0) process.exit(r.status ?? 1);
      // Publishing makes webhooks and schedules live the next time n8n starts.
      r = run(['publish:workflow', `--id=${wf.id}`]);
      if (r.status !== 0) process.exit(r.status ?? 1);
    }
    console.log('Imported and published. Start n8n with: npm run services:start (or npm run n8n:start)');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true }); // removes the plaintext credential file
  }
} else if (cmd === 'executions') {
  const { DatabaseSync } = await import('node:sqlite');
  const dbFile = path.join(userFolder, '.n8n/database.sqlite');
  if (!existsSync(dbFile)) { console.error(`No n8n database at ${dbFile}. Start n8n once first.`); process.exit(1); }
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const limit = Number(process.argv[3] ?? 20);
  const rows = db.prepare(
    `SELECT e.id, w.name AS workflow, e.status, e.mode, e.startedAt, e.stoppedAt
     FROM execution_entity e LEFT JOIN workflow_entity w ON w.id = e.workflowId ORDER BY e.id DESC LIMIT ?`).all(limit);
  if (rows.length === 0) console.log('No executions recorded yet.');
  else console.table(rows);
  db.close();
} else {
  console.log('Usage: node scripts/n8n.mjs <start|import|executions [count]>');
  process.exit(1);
}
