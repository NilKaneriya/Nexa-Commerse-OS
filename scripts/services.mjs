// Start, stop and check the local dev services on Windows.
//
//   npm run services:start              start everything that is not already running (db, api, web, n8n)
//   npm run services:stop               stop everything
//   npm run services:status             show what is running
//   npm run services:start -- api n8n   act on named services only (db | api | web | n8n)
//
// Services run in the background; logs are in .data/logs. Data is never deleted by stop.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const logDir = path.join(root, '.data/logs');
const node = process.execPath;
const tsx = path.join(root, 'node_modules/tsx/dist/cli.mjs');
const pgCtl = path.join(root, 'node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe');

const SERVICES = {
  db:  { port: 5432, label: 'PostgreSQL', url: 'localhost:5432', cwd: root, args: [path.join(root, 'scripts/dev-db.mjs')], wait: 180 },
  api: { port: 4000, label: 'API', url: 'http://localhost:4000/api/health', cwd: root, args: [tsx, '--env-file=.env', 'apps/api/src/server.ts'], wait: 60 },
  web: { port: 5173, label: 'Web app', url: 'http://localhost:5173', cwd: path.join(root, 'apps/web'), args: [path.join(root, 'node_modules/vite/bin/vite.js')], wait: 60 },
  n8n: { port: 5678, label: 'n8n', url: 'http://localhost:5678', cwd: root, args: [path.join(root, 'scripts/n8n.mjs'), 'start'], wait: 180 },
};
const START_ORDER = ['db', 'api', 'web', 'n8n'];
const STOP_ORDER = ['web', 'api', 'n8n', 'db'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = (port) => new Promise((resolve) => {
  // Try both loopbacks: Vite binds IPv6 only, the API and n8n bind IPv4.
  let pending = 2, up = false;
  for (const host of ['127.0.0.1', '::1']) {
    const s = net.connect({ port, host });
    s.setTimeout(1500);
    const done = (ok) => { s.destroy(); up ||= ok; if (--pending === 0) resolve(up); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.once('timeout', () => done(false));
  }
});

function pidsOnPort(port) {
  const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8' }).stdout ?? '';
  const pids = new Set();
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/);
    if (m && Number(m[1]) === port) pids.add(Number(m[2]));
  }
  return [...pids];
}

async function waitForPort(port, seconds, wantUp) {
  for (let i = 0; i < seconds; i++) {
    if ((await listening(port)) === wantUp) return true;
    await sleep(1000);
  }
  return false;
}

async function start(name) {
  const s = SERVICES[name];
  if (await listening(s.port)) { console.log(`${s.label}: already running (port ${s.port})`); return true; }
  if (name === 'db' && !existsSync(path.join(root, '.env'))) { console.error('Missing .env. Copy .env.example to .env first.'); return false; }
  mkdirSync(logDir, { recursive: true });
  const log = openSync(path.join(logDir, `${name}.log`), 'a');
  const child = spawn(node, s.args, { cwd: s.cwd, detached: true, windowsHide: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  closeSync(log);
  process.stdout.write(`${s.label}: starting`);
  const timer = setInterval(() => process.stdout.write('.'), 3000);
  const ok = await waitForPort(s.port, s.wait, true);
  clearInterval(timer);
  console.log(ok ? ` ready (${s.url})` : ` NOT READY after ${s.wait}s. See .data\\logs\\${name}.log`);
  if (ok && name === 'db') {
    const r = spawnSync(node, [tsx, '--env-file=.env', 'apps/api/src/db/migrate-cli.ts'], { cwd: root, encoding: 'utf8' });
    console.log(`Database migrations: ${(r.stdout || r.stderr).trim().split('\n').pop()}`);
    if (r.status !== 0) return false;
  }
  return ok;
}

async function stop(name) {
  const s = SERVICES[name];
  if (!(await listening(s.port))) { console.log(`${s.label}: not running`); return true; }
  if (name === 'db') {
    // Graceful PostgreSQL shutdown so no recovery is needed next time.
    const r = spawnSync(pgCtl, ['stop', '-m', 'fast', '-D', path.join(root, '.data/postgres')], { encoding: 'utf8' });
    if (r.status !== 0) console.log(`pg_ctl: ${(r.stderr || r.stdout).trim()}`);
  } else {
    for (const pid of pidsOnPort(s.port)) {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T'], { stdio: 'ignore' }); } catch { /* needs force below */ }
    }
    if (!(await waitForPort(s.port, 8, false))) {
      for (const pid of pidsOnPort(s.port)) {
        try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
      }
    }
  }
  const down = await waitForPort(s.port, 20, false);
  console.log(`${s.label}: ${down ? 'stopped' : 'STILL RUNNING (could not stop)'}`);
  // The dev-db wrapper process outlives PostgreSQL; remove it so a restart starts clean.
  if (name === 'db' && down) {
    const out = spawnSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'scripts.dev-db.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], { encoding: 'utf8' });
    if (out.status !== 0) console.log('Could not remove the database wrapper process; it is harmless.');
  }
  return down;
}

async function status() {
  for (const name of START_ORDER) {
    const s = SERVICES[name];
    const up = await listening(s.port);
    console.log(`${s.label.padEnd(11)} ${up ? 'RUNNING' : 'stopped'}  ${s.url}`);
  }
}

const [cmd, ...names] = process.argv.slice(2);
const bad = names.filter((n) => !(n in SERVICES));
if (!['start', 'stop', 'status'].includes(cmd ?? '') || bad.length) {
  console.log('Usage: node scripts/services.mjs <start|stop|status> [db] [api] [web] [n8n]');
  process.exit(1);
}
const pick = (order) => (names.length ? order.filter((n) => names.includes(n)) : order);

let ok = true;
if (cmd === 'start') for (const n of pick(START_ORDER)) ok = (await start(n)) && ok;
if (cmd === 'stop') for (const n of pick(STOP_ORDER)) ok = (await stop(n)) && ok;
if (cmd !== 'stop' || names.length === 0) { console.log(''); await status(); }
process.exit(ok ? 0 : 1);
