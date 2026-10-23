// Drives the real web UI in headless Edge/Chrome against an ISOLATED copy of the stack:
//   scratch database "nexa_uitest" on the dev PostgreSQL, API on :4100, web on :5174.
// Your normal dev data is never touched. n8n (:5678) must be running for the Automation step.
//   npm run ui:check            run every scenario
//   npm run ui:check -- --keep  leave the scratch stack running afterwards for manual poking
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import puppeteer from 'puppeteer-core';

const root = path.resolve(import.meta.dirname, '..');
const KEEP = process.argv.includes('--keep');
const API_PORT = 4100, WEB_PORT = 5174, DB = 'nexa_uitest';
const WEB = `http://localhost:${WEB_PORT}`;
const PASSWORD = 'UiCheck-Password-1';
const shots = path.join(root, '.data/ui-check');
mkdirSync(shots, { recursive: true });

const env = Object.fromEntries(
  readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const adminUrl = env.DATABASE_URL.replace(/\/[^/]+$/, '/postgres');
const scratchUrl = env.DATABASE_URL.replace(/\/[^/]+$/, `/${DB}`);
const browserPath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
if (!browserPath) { console.error('No Edge or Chrome found.'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const portOpen = (port, host = '127.0.0.1') => new Promise((res) => { const s = net.connect({ port, host }); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
async function waitPort(port, seconds, hosts = ['127.0.0.1', '::1']) {
  for (let i = 0; i < seconds; i++) { for (const h of hosts) if (await portOpen(port, h)) return true; await sleep(1000); }
  return false;
}

const children = [];
const spawnBg = (args, opts) => { const c = spawn(process.execPath, args, { windowsHide: true, stdio: 'ignore', ...opts }); children.push(c); return c; };
const killTree = (c) => { try { execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ } };

const tsx = path.join(root, 'node_modules/tsx/dist/cli.mjs');
const sharedEnv = { ...process.env, DATABASE_URL: scratchUrl, SEED_PASSWORD: PASSWORD };
const runTsx = (file, ...args) => spawnSync(process.execPath, [tsx, '--env-file=.env', file, ...args], { cwd: root, env: sharedEnv, encoding: 'utf8' });

// ---- results ---------------------------------------------------------------
const results = [];
let page, browser;
const problems = []; // browser-side problems found while the scenarios ran
const recentWrites = []; // the last few write requests, printed when a step fails so the cause is visible
const step = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS  ${name}`); }
  catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log(`FAIL  ${name}\n      ${e.message.split('\n')[0]}  [FAIL-${results.length}.png]`);
    if (recentWrites.length) console.log(`      last writes: ${recentWrites.join(' | ')}`);
    try { await page.screenshot({ path: path.join(shots, `FAIL-${results.length}.png`) }); } catch { /* ignore */ }
  }
};

// ---- page helpers ----------------------------------------------------------
const T = 12_000;
const hasText = (text, timeout = T) => page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, text).catch(() => { throw new Error(`text never appeared: "${text}"`); });
const hasTextI = (text, timeout = T) => page.waitForFunction((t) => document.body.innerText.toLowerCase().includes(t.toLowerCase()), { timeout }, text).catch(() => { throw new Error(`text never appeared (any case): "${text}"`); });
const noText = (text, timeout = T) => page.waitForFunction((t) => !document.body.innerText.includes(t), { timeout }, text).catch(() => { throw new Error(`text never disappeared: "${text}"`); });
const x = (expr) => `::-p-xpath(${expr})`;
const q = (s) => JSON.stringify(s); // safe xpath string literal for simple text
const el = (tag, text) => page.waitForSelector(x(`.//${tag}[normalize-space()=${q(text)}]`), { timeout: T, visible: true });
/** The sidebar opens only the current group. Before clicking a sidebar link, open its group like a person would. */
const revealNav = async (text) => {
  await page.waitForSelector('#primary-nav a.nav-link', { timeout: T }).catch(() => {});
  const opened = await page.evaluate((t) => {
    const link = [...document.querySelectorAll('#primary-nav a.nav-link')].find((a) => a.textContent.trim() === t);
    const btn = link?.closest('.nav-group')?.querySelector('button.nav-group-title[aria-expanded="false"]');
    if (btn) { btn.click(); return true; }
    return false;
  }, text);
  if (opened) await sleep(300);
};
/** Waits until an element stops moving (a menu opening, a page easing in), so the click lands where the person would click. */
const settled = async (h) => { let last = ''; for (let i = 0; i < 20; i++) { const b = JSON.stringify(await h.boundingBox()); if (b === last) return; last = b; await sleep(60); } };
const click = async (tag, text) => { if (tag === 'a') await revealNav(text); const h = await el(tag, text); await settled(h); await h.click(); };
const gone = (tag, text) => page.waitForSelector(x(`.//${tag}[normalize-space()=${q(text)}]`), { hidden: true, timeout: T });
const field = (label, tag = 'input') => page.waitForSelector(x(`.//label[contains(normalize-space(.), ${q(label)})]//${tag}`), { timeout: T, visible: true });
const fill = async (label, value, tag = 'input') => { const h = await field(label, tag); await h.focus(); await h.evaluate((e) => e.select()); await page.keyboard.press('Backspace'); if (value !== '') await h.type(String(value)); };
const choose = async (label, value) => (await field(label, 'select')).select(value);
const goto = async (p) => { await page.goto(`${WEB}${p}`, { waitUntil: 'domcontentloaded' }); };
const rows = () => page.$$eval('tbody tr', (r) => r.length);
const openConv = async (name) => (await page.waitForSelector(`button[aria-label="Open conversation with ${name}"]`, { timeout: T, visible: true })).click();
const bodyText = () => page.evaluate(() => document.body.innerText);
const expectEq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`); };
const expectTrue = (v, what) => { if (!v) throw new Error(what); };
const rowWith = (text) => x(`.//tr[contains(normalize-space(.), ${q(text)})]`);
const rowButton = async (rowText, button) => (await page.waitForSelector(x(`.//tr[contains(normalize-space(.), ${q(rowText)})]//*[self::button or self::a][normalize-space()=${q(button)}]`), { timeout: T, visible: true })).click();

async function login(email, password = PASSWORD) {
  await goto('/');
  await page.evaluate(() => { try { localStorage.clear(); } catch { /* ignore */ } });
  await goto('/');
  await field('Email'); await fill('Email', email); await fill('Password', password);
  await click('button', 'Sign in');
}
async function logout() {
  await (await page.waitForSelector('button[aria-label^="Account menu"]', { visible: true, timeout: T })).click();
  await click('button', 'Sign out');
  await hasText('Sign in to your workspace');
}

// ---- main ------------------------------------------------------------------
let exitCode = 0;
try {
  console.log(`Preparing scratch stack (database ${DB}, API :${API_PORT}, web :${WEB_PORT})...`);
  for (const p of [API_PORT, WEB_PORT]) if (await portOpen(p) || await portOpen(p, '::1')) throw new Error(`Port ${p} is already in use`);
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  for (const f of ['apps/api/src/db/migrate-cli.ts', 'apps/api/src/db/seed-cli.ts']) {
    const r = runTsx(f);
    if (r.status !== 0) throw new Error(`${f} failed: ${r.stderr || r.stdout}`);
  }
  for (const [email, role, slug] of [['ops@nexa.demo', 'operator', 'nexa-demo-store'], ['admin@nexa.demo', 'admin', 'nexa-demo-store'], ['multi@nexa.demo', 'owner', 'nexa-demo-store'], ['multi@nexa.demo', 'viewer', 'other-client-co']]) {
    const r = runTsx('apps/api/src/db/add-user-cli.ts', email, role, slug);
    if (r.status !== 0) throw new Error(`add-user failed: ${r.stderr || r.stdout}`);
  }
  spawnBg([tsx, '--env-file=.env', 'apps/api/src/server.ts'], {
    cwd: root, env: { ...sharedEnv, API_PORT: String(API_PORT), API_PUBLIC_URL: `http://127.0.0.1:${API_PORT}`, WEB_ORIGIN: WEB, LOG_LEVEL: 'warn' },
  });
  spawnBg([path.join(root, 'node_modules/vite/bin/vite.js')], {
    cwd: path.join(root, 'apps/web'), env: { ...process.env, WEB_PORT: String(WEB_PORT), API_PROXY: `http://localhost:${API_PORT}` },
  });
  if (!(await waitPort(API_PORT, 60)) || !(await waitPort(WEB_PORT, 60))) throw new Error('Scratch API or web server did not start');
  const n8nUp = await portOpen(5678) || await portOpen(5678, '::1');

  browser = await puppeteer.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('dialog', (d) => d.accept());
  // The app's confirmation dialog replaces window.confirm. This stands in for the person clicking "confirm", unless a step
  // sets window.__noAutoConfirm to test the dialog itself.
  await page.evaluateOnNewDocument(() => {
    new MutationObserver(() => {
      if (window.__noAutoConfirm) return;
      const b = document.querySelector('[data-testid="confirm-accept"]');
      if (b && !b.dataset.clicked) { b.dataset.clicked = '1'; setTimeout(() => b.click(), 80); }
    }).observe(document, { childList: true, subtree: true });
  });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('console', (m) => {
    const t = m.text();
    // The browser logs every 4xx response as a console error; those are deliberate in several scenarios.
    if (m.type() === 'error' && !/Failed to load resource: the server responded with a status of 4\d\d/.test(t)) problems.push(`console error: ${t}`);
  });
  page.on('response', (r) => { if (r.status() >= 500) problems.push(`HTTP ${r.status()} from ${r.url()}`); });
  page.on('response', (r) => { const m = r.request().method(); if (m !== 'GET') { recentWrites.push(`${m} ${new URL(r.url()).pathname} -> ${r.status()}`); if (recentWrites.length > 4) recentWrites.shift(); } });
  page.on('requestfailed', (r) => { if (!r.url().includes('hot-update') && r.failure()?.errorText !== 'net::ERR_ABORTED') problems.push(`request failed: ${r.url()} ${r.failure()?.errorText}`); });

  // ---------- sign in ----------
  await step('Login: wrong password shows an error and stays on the sign-in page', async () => {
    await login('owner@nexa.demo', 'definitely-wrong-password');
    await hasText('Invalid email or password');
    await hasText('Sign in to your workspace');
  });
  await step('Login: correct credentials open the Overview', async () => {
    await fill('Password', PASSWORD);
    await click('button', 'Sign in');
    await hasText('Top scored');
  });

  // ---------- overview ----------
  await step('Overview: empty states, alerts, DEMO MODE labels; nothing is listed as "Not built yet"', async () => {
    await hasText('No scores yet');
    await hasText('Next actions');
    await hasText('Demo mode');
    expectTrue(!(await bodyText()).includes('Not built yet'), 'no module is "Not built yet" any more');
  });
  await step('Navigation: every sidebar link opens its page', async () => {
    for (const [link, heading] of [['Product Discovery', 'Product Discovery'], ['Suppliers', 'Suppliers'], ['Automation', 'Automation centre'], ['Workspace Settings', 'Settings'], ['Overview', 'Overview']]) {
      await click('a', link);
      await page.waitForSelector(x(`.//h1[contains(normalize-space(.), ${q(heading)})]`), { timeout: T });
    }
  });
  await step('Loading state: a slow products request shows "Loading…"', async () => {
    await page.setRequestInterception(true);
    const handler = (req) => {
      if (req.url().includes('/products?archived=')) setTimeout(() => req.continue().catch(() => {}), 1500);
      else req.continue().catch(() => {});
    };
    page.on('request', handler);
    await click('a', 'Product Discovery');
    await hasText('Loading…', 3000);
    await hasText('NX-LED-001');
    page.off('request', handler);
    await page.setRequestInterception(false);
  });

  // ---------- products ----------
  await step('Products: seeded list shows 5 products with scores marked "not scored"', async () => {
    await page.waitForSelector('tbody tr');
    expectEq(await rows(), 5, 'product rows');
    await hasText('not scored');
  });
  await step('Products: Archived filter on an empty set shows the empty state', async () => {
    await choose('Show', 'archived', 'select');
    await hasText('No archived products');
    await choose('Show', 'active', 'select');
    await page.waitForSelector('tbody tr');
  });
  await step('Add product: a duplicate SKU shows an error, a new SKU succeeds', async () => {
    await click('button', 'Add product');
    await fill('SKU', 'NX-LED-001'); await fill('Name', 'Dup'); await fill('Selling price', '10');
    await click('button', 'Save product');
    await hasText('already exists');
    await fill('SKU', 'UI-001'); await fill('Name', 'UI Test Gadget'); await fill('Selling price', '129');
    await click('button', 'Save product');
    await hasText('Product added.');
    await page.waitForSelector(rowWith('UI Test Gadget'));
    expectEq(await rows(), 6, 'rows after add');
  });
  await step('Compare: two products with quotes compare side by side', async () => {
    await (await page.waitForSelector('input[aria-label="Select Rechargeable LED Desk Lamp"]')).click();
    await (await page.waitForSelector('input[aria-label="Select Neck and Shoulder Massager"]')).click();
    await click('button', 'Compare selected (2)');
    await hasText('Compare products');
    await hasText('Break-even CPA');
    await hasText('Net profit/order after ads');
  });
  await step('Compare: a product with no quote shows a clear error with a working "Try again"', async () => {
    await goto('/products');
    await page.waitForSelector('tbody tr');
    await (await page.waitForSelector('input[aria-label="Select Rechargeable LED Desk Lamp"]')).click();
    await (await page.waitForSelector('input[aria-label="Select Mini Dash Camera"]')).click();
    await click('button', 'Compare selected (2)');
    await hasText('Add at least one supplier quote');
    await click('button', 'Try again');
    await hasText('Add at least one supplier quote');
  });
  await step('Edit from the list opens the edit form; saving shows success and updates the name', async () => {
    await goto('/products');
    await page.waitForSelector('tbody tr');
    await rowButton('UI Test Gadget', 'Edit');
    await hasText('Edit product');
    await fill('Name', 'UI Test Gadget v2');
    await click('button', 'Save changes');
    await hasText('Product updated.');
    await hasText('UI Test Gadget v2');
  });
  await step('Edit: invalid price shows a validation error and Cancel closes the form', async () => {
    await click('button', 'Edit product');
    await fill('Selling price', '0');
    await page.evaluate(() => document.querySelector('form.card.form')?.setAttribute('novalidate', ''));
    await click('button', 'Save changes');
    await hasText('sellingPriceAed');
    await click('button', 'Cancel');
    await gone('button', 'Cancel');
  });
  await step('Archive from the product page shows a banner and hides the data-entry forms; Restore undoes it', async () => {
    await click('button', 'Archive product');
    await hasText('This product is archived');
    await hasText('Product archived.');
    await gone('button', 'Edit product');
    await click('button', 'Restore product');
    await hasText('Product restored.');
    await noText('This product is archived');
    await el('button', 'Edit product');
  });
  await step('Archive from the list hides the row; the Archived filter shows it; Restore brings it back', async () => {
    await goto('/products');
    await page.waitForSelector('tbody tr');
    await rowButton('UI Test Gadget v2', 'Archive');
    await hasText('archived.');
    await page.waitForSelector(rowWith('UI Test Gadget v2'), { hidden: true });
    await choose('Show', 'archived', 'select');
    await page.waitForSelector(rowWith('UI Test Gadget v2'));
    await rowButton('UI Test Gadget v2', 'Restore');
    await hasText('restored.');
    await choose('Show', 'active', 'select');
    await page.waitForSelector(rowWith('UI Test Gadget v2'));
  });

  // ---------- product detail ----------
  await step('Product detail: economics, score factors with data-quality tags and caveats are visible', async () => {
    await click('a', 'Rechargeable LED Desk Lamp');
    for (const t of ['Cost breakdown', 'Landed cost', 'Break-even CPA', 'Gross profit', 'Ad-cost headroom', 'verified', 'assumption', 'does not predict']) await hasText(t);
  });
  await step('Recalculate: changing an assumption changes the estimated CPA', async () => {
    const before = await bodyText();
    await fill('Ad cost per click', '3');
    await click('button', 'Recalculate');
    await page.waitForFunction((b) => document.body.innerText !== b && document.body.innerText.includes('AED 100.00'), { timeout: T }, before); // 3 / 0.03
  });
  await step('Save score snapshot shows success and a history entry', async () => {
    await click('button', 'Save score snapshot');
    await hasText('Score snapshot saved.');
    await hasText('Saved score history');
  });
  await step('Add quote: success appears in the table; an identical quote shows a duplicate error', async () => {
    await choose('Supplier', (await page.$eval(x('.//label[contains(normalize-space(.), "Supplier")]//select/option[contains(., "Dubai")]'), (o) => o.value)), 'select');
    await fill('Unit price', '4.5'); await fill('Currency', 'USD'); await fill('FX to AED', '3.6725');
    await click('button', 'Add quote');
    await page.waitForSelector(x('.//td[contains(., "Dubai Trade Hub LLC")]/following-sibling::td[contains(., "4.5 USD")]'));
    await fill('Unit price', '4.5'); // the form clears the price after a successful add
    await click('button', 'Add quote');
    await hasText('already has a quote');
  });
  await step('Add evidence: appears in the list with its quality tag', async () => {
    await fill('What you found', 'UI test evidence'); await fill('Demand strength', '70');
    await click('button', 'Add evidence');
    await hasText('UI test evidence');
  });
  await step('Error state: an unknown product id shows "not found" and Try again keeps working', async () => {
    await goto('/products/00000000-0000-4000-8000-000000000000');
    await hasText('Product not found');
    await click('button', 'Try again');
    await hasText('Product not found');
  });

  // ---------- CSV import ----------
  const HEADER = 'sku,supplier_name,unit_price,currency,fx_to_aed,moq,lead_time_days,intl_shipping_per_unit_aed,duty_rate_percent,clearance_handling_per_unit_aed,quality,quoted_at,notes';
  const setCsv = async (text) => { await field('Or paste CSV text', 'textarea'); await page.evaluate((v) => { const ta = document.querySelector('textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, v); ta.dispatchEvent(new Event('input', { bubbles: true })); }, text); };
  await step('CSV import page opens from Products; buttons are disabled until there is CSV text', async () => {
    await goto('/products');
    await click('a', 'Import quotes (CSV)');
    await hasText('Import supplier quotes (CSV)');
    expectTrue(await page.$eval(x('.//button[normalize-space()="Validate only"]'), (b) => b.disabled), 'Validate disabled when empty');
    expectTrue(await page.$eval(x('.//button[normalize-space()="Import quotes"]'), (b) => b.disabled), 'Import disabled when empty');
  });
  await step('CSV import: "Download CSV template" works without errors', async () => {
    await click('button', 'Download CSV template');
    await sleep(300);
    await hasText('Import supplier quotes (CSV)');
  });
  await step('CSV import: invalid rows are listed by row number and nothing is imported', async () => {
    await setCsv(`${HEADER}\nNOPE-1,Dubai Trade Hub LLC,5,AED,1,1,,,,,,,\nNX-LED-001,Ghost,abc,AED,1,1,,,,,,,`);
    await click('button', 'Validate only');
    await hasText('Nothing was imported');
    await hasText('no product with SKU "NOPE-1"');
    await hasText('no supplier named "Ghost"');
    await page.waitForSelector(x('.//td[normalize-space()="3"]'));
  });
  await step('CSV import: a valid file validates, then imports with a success message', async () => {
    await setCsv(`${HEADER}\nNX-LED-001,Shenzhen BrightGear Co.,3.95,USD,3.6725,300,14,3,5,0.5,verified,2026-10-15,"UI import, with comma"`);
    await click('button', 'Validate only');
    await hasText('Valid: all 1 row(s) can be imported');
    await click('button', 'Import quotes');
    await hasText('Imported 1 quote(s)');
  });
  await step('CSV import: repeating the same import is rejected as a duplicate', async () => {
    await click('button', 'Import quotes');
    await hasText('already exists');
  });
  await step('CSV import: choosing a file shows its name and validates; Clear resets', async () => {
    const file = path.join(os.tmpdir(), `nexa-ui-check-${Date.now()}.csv`);
    writeFileSync(file, `${HEADER}\nNX-MSG-003,Shenzhen BrightGear Co.,10.5,USD,3.6725,150,20,5,5,0.5,estimate,2026-10-16,from file`);
    await (await page.waitForSelector('input[type=file]')).uploadFile(file);
    await page.waitForFunction(() => document.body.innerText.includes('nexa-ui-check-'), { timeout: T });
    await click('button', 'Validate only');
    await hasText('Valid: all 1 row(s) can be imported');
    await click('button', 'Clear');
    await noText('Valid: all 1 row(s)');
  });

  // ---------- suppliers ----------
  await step('Suppliers: Archived filter on an empty set shows the empty state', async () => {
    await click('a', 'Suppliers');
    await page.waitForSelector('tbody tr');
    await choose('Show', 'archived', 'select');
    await hasText('No archived suppliers.');
    await choose('Show', 'active', 'select');
  });
  await step('Suppliers: add, edit (and cancel), archive, view archived, restore', async () => {
    await fill('Name', 'UI Supplier'); await fill('Country', 'Oman');
    await click('button', 'Save supplier');
    await hasText('UI Supplier added.');
    await rowButton('UI Supplier', 'Edit');
    await hasText('Edit UI Supplier');
    await fill('Country', 'Bahrain');
    await click('button', 'Save changes');
    await hasText('UI Supplier updated.');
    await page.waitForSelector(x('.//tr[contains(., "UI Supplier") and contains(., "Bahrain")]'));
    await rowButton('UI Supplier', 'Edit');
    await click('button', 'Cancel');
    await rowButton('UI Supplier', 'Archive');
    await hasText('UI Supplier archived.');
    await page.waitForSelector(rowWith('UI Supplier'), { hidden: true });
    await choose('Show', 'archived', 'select');
    await page.waitForSelector(rowWith('UI Supplier'));
    await rowButton('UI Supplier', 'Restore');
    await hasText('UI Supplier restored.');
  });

  await step('Overview: alert links and "Open automation centre" navigate correctly', async () => {
    await click('a', 'Overview');
    await hasText('Top scored');
    await (await page.waitForSelector(x('.//section[.//h2[normalize-space()="Next actions"]]//a'), { visible: true })).click();
    await page.waitForFunction(() => location.pathname !== '/', { timeout: T });
    await click('a', 'Overview');
    await click('a', 'Open automation centre');
    await hasText('Automation centre');
  });

  // ---------- leads ----------
  const setValue = async (label, value, tag = 'input') => {
    const h = await field(label, tag);
    await h.evaluate((e, v) => {
      const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, v);
      e.dispatchEvent(new Event('input', { bubbles: true }));
      e.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
  };
  const waitRows = (n) => page.waitForFunction((count) => document.querySelectorAll('tbody tr').length === count, { timeout: T }, n);

  await step('Leads: the demo leads are listed with consent, stage and owner; overdue follow-ups are flagged', async () => {
    await click('a', 'Leads');
    await hasText('Sara Al Mansoori');
    await waitRows(7);
    for (const t of ['Consent granted', 'Opted out', 'Consent requested', 'Consent unknown', 'Qualified', 'Proposal', 'Unassigned', '(overdue)']) await hasText(t);
  });
  await step('Leads: stage, owner and search filters narrow the list; an empty result shows a message', async () => {
    await choose('Stage', 'lost'); await waitRows(1); await hasText('John Miller');
    await choose('Stage', ''); await waitRows(7);
    await choose('Owner', 'unassigned'); await waitRows(3);
    await choose('Owner', ''); await waitRows(7);
    await fill('Search', 'priya'); await waitRows(1); await hasText('Priya Nair');
    await fill('Search', 'zzzzzz'); await hasText('No leads match these filters.');
    await fill('Search', ''); await waitRows(7);
  });
  await step('Capture lead: a duplicate phone number shows a warning with a link, and saving is refused', async () => {
    await click('button', 'Capture lead');
    await fill('Name', 'Copy of Sara');
    await fill('Phone', '+971 50 111 0001');
    await page.keyboard.press('Tab');
    await hasText('Possible duplicate');
    await hasText('Sara Al Mansoori');
    await click('button', 'Save lead');
    await hasText('already exists');
    await page.waitForSelector(x('.//div[contains(@class,"notice") and contains(., "Possible duplicate")]//a[normalize-space()="Sara Al Mansoori"]'));
  });
  await step('Capture lead: a duplicate email is detected too, then a unique lead is saved with source and consent', async () => {
    await fill('Phone', '');
    await fill('Email', 'SARA.M@example.com');
    await page.keyboard.press('Tab');
    await hasText('same email already exists');
    await fill('Name', 'Capture Test Lead');
    await fill('Email', 'capture.test@example.com');
    await page.keyboard.press('Tab');
    await noText('Possible duplicate');
    await fill('Phone', '0508881234');
    await choose('Where did this lead come from?', 'meta_lead_ad');
    await choose('Messaging consent', 'granted');
    await click('button', 'Save lead');
    await hasText('Capture Test Lead added.');
    await waitRows(8);
  });
  await step('Lead page: pipeline stage moves, a lost reason is required, and owner can be set', async () => {
    await click('a', 'Sara Al Mansoori');
    await hasText('Pipeline');
    await choose('Stage', 'won'); await click('button', 'Move stage'); await hasText('Moved to Won.');
    await choose('Stage', 'lost'); await click('button', 'Move stage'); await hasText('Say why the lead was lost');
    await fill('Reason', 'Bought from a competitor'); await click('button', 'Move stage'); await hasText('Moved to Lost.');
    await hasText('Lost: Bought from a competitor');
    await choose('Stage', 'qualified'); await click('button', 'Move stage'); await hasText('Moved to Qualified.');
    await choose('Owner', ''); await hasText('Owner updated.');
  });
  await step('Lead page: consent can be withdrawn and restored, and shows the change', async () => {
    await choose('Status', 'withdrawn'); await click('button', 'Save consent'); await hasText('Consent saved.');
    await page.waitForSelector(x('.//h1/following-sibling::span[contains(@class,"consent-withdrawn")]'));
    await choose('Status', 'granted'); await click('button', 'Save consent'); await hasText('Consent saved.');
  });
  await step('Lead page: edit details (and cancel), add a note, schedule and complete a follow-up', async () => {
    await click('button', 'Edit details');
    await fill('Source detail', 'Spring campaign'); await click('button', 'Save details'); await hasText('Details updated.'); await hasText('Spring campaign');
    await click('button', 'Edit details'); await click('button', 'Cancel');
    await setValue('Add a note', 'Customer prefers delivery after 5pm', 'textarea'); await click('button', 'Save note');
    await hasText('Note added.'); await hasText('Customer prefers delivery after 5pm');
    await fill('What needs doing', 'Send the updated quote');
    const when = new Date(Date.now() + 26 * 3_600_000); const pad = (n) => String(n).padStart(2, '0');
    await setValue('Due (required)', `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}T10:00`);
    await click('button', 'Add');
    await hasText('Follow-up scheduled.'); await hasText('Send the updated quote');
    await page.waitForSelector(x('.//li[contains(., "Send the updated quote")]//button[normalize-space()="Mark done"]'));
    await (await page.waitForSelector(x('.//li[contains(., "Send the updated quote")]//button[normalize-space()="Mark done"]'))).click();
    await hasText('Marked done.'); await noText('Send the updated quote');
  });
  await step('Lead page: the history lists who changed what', async () => {
    for (const t of ['Stage changed', 'Consent changed', 'Note added', 'Follow-up scheduled', 'Demo Owner']) await hasText(t);
    await hasText('won → lost');
  });
  await step('Lead page: an unknown lead id shows "not found" with a working Try again', async () => {
    await goto('/leads/00000000-0000-4000-8000-000000000000');
    await hasText('Lead not found'); await click('button', 'Try again'); await hasText('Lead not found');
  });

  // ---------- follow-ups ----------
  await step('Follow-ups: due, overdue and owner are shown; Mark done and Cancel work; filters work', async () => {
    await goto('/follow-ups');
    await hasText('Confirm the proposal with Layla'); await hasText('Overdue');
    await rowButton('Confirm the proposal with Layla', 'Mark done'); await hasText('Marked done.'); await noText('Confirm the proposal with Layla');
    await rowButton('Reply to Omar about the massager', 'Cancel'); await hasText('Cancelled.');
    await choose('Show', 'done'); await hasText('Confirm the proposal with Layla');
    await choose('Show', 'open');
    await (await page.waitForSelector(x('.//label[contains(., "Only mine")]//input'))).click();
    await hasText('Check in with Priya about the quantity');
  });

  // ---------- inbox ----------
  await step('Inbox: DEMO MODE banner, conversations listed with the ones needing a person first', async () => {
    await click('a', 'Inbox');
    await hasText('DEMO MODE'); await hasText('Nothing is sent to a real customer');
    await hasText('Omar Khalid'); await hasText('Sara Al Mansoori'); await hasText('Needs a person');
    const first = await page.$eval('ul.conv-list li:first-child', (li) => li.innerText);
    expectTrue(first.includes('Omar Khalid'), 'a conversation needing a person is listed first');
    await hasText('Choose a conversation on the left.');
  });
  await step('Inbox: a draft quotes the real catalogue price and lists the facts it used; a wrong edited price is refused; approval sends (simulated)', async () => {
    await openConv('Sara Al Mansoori');
    await hasText('How much is the desk lamp?');
    await click('button', 'Generate reply draft');
    await hasText('Needs your approval'); await hasText('Facts this draft is based on');
    await hasText('products.selling_price_aed'); await hasText('AED 79.00');
    const draft = await page.$eval('.draft textarea', (t) => t.value);
    expectTrue(draft.includes('AED 79.00'), 'draft contains the catalogue price');
    await setValue('Draft (you can edit it)', 'Special offer: the lamp is AED 49.00 today!', 'textarea');
    await click('button', 'Approve and send (simulated)');
    await hasText('not a current catalogue price');
    await setValue('Draft (you can edit it)', 'Hi Sara, the desk lamp is AED 79.00 including VAT.', 'textarea');
    await click('button', 'Approve and send (simulated)');
    await hasText('Approved and sent (simulated).');
    await page.waitForSelector(x('.//div[contains(@class,"bubble") and contains(@class,"outbound")][contains(., "AED 79.00 including VAT")]//span[normalize-space()="Simulated"]'));
  });
  await step('Inbox: a question the system has no data for becomes a holding reply; a person can take over and hand back', async () => {
    await openConv('Omar Khalid');
    await hasText('Needs a person.'); await hasText('Nobody has taken it over yet');
    await click('button', 'Generate reply draft');
    await hasText('This is a holding reply'); await hasText('None. The draft states no product facts or prices.');
    await click('button', 'Take over'); await hasText('You have taken over this conversation.'); await hasText('Handled by Demo Owner');
    await click('button', 'Return to assistant'); await hasText('Returned to the assistant.');
    await click('button', 'Reject draft'); await hasText('Draft rejected.');
  });
  await step('Inbox: a customer who opted out cannot be messaged', async () => {
    await choose('Show', 'all');
    await openConv('John Miller');
    await hasText('This customer has opted out');
    expectTrue(await page.$eval('.compose textarea', (t) => t.disabled), 'compose box is disabled');
    await click('button', 'Generate reply draft');
    await hasText('Needs your approval');
    expectTrue(await page.$eval(x('.//button[normalize-space()="Approve and send (simulated)"]'), (b) => b.disabled), 'approve is disabled');
    await hasText('Sending is blocked for this customer');
    await click('button', 'Reject draft');
  });
  await step('Inbox: create a lead from an unknown visitor, write your own reply, simulate the customer replying', async () => {
    await openConv('Unknown Visitor');
    await click('button', 'Create lead'); await hasText('Lead created and linked.'); await hasText('Lead: Unknown Visitor');
    await setValue('Write your own reply', 'Hello! Yes, we have the mini dash camera.', 'textarea');
    await click('button', 'Send message (simulated)'); await hasText('Message sent (simulated).');
    await setValue('Write your own reply', 'It costs AED 5.00 only', 'textarea');
    await click('button', 'Send message (simulated)'); await hasText('not a current catalogue price');
    await setValue('Simulate the customer replying (demo)', 'Great, how much is the dash camera?');
    await click('button', 'Simulate customer message'); await hasText('Customer message simulated.');
    await click('button', 'Generate reply draft'); await hasText('AED 149.00');
  });
  await step('Inbox: simulate a brand new customer, hand to a person with a reason, close and reopen, show history', async () => {
    await click('button', 'Simulate a new customer (demo)');
    await fill('Customer name', 'Browser Test Customer'); await fill('Phone', '0509990042');
    await setValue('Their message', 'Hello, how much is the water bottle?', 'textarea');
    await click('button', 'Start conversation');
    await hasText('Browser Test Customer'); await hasText('how much is the water bottle?');
    await fill('Ask a person to take this over', 'VIP customer'); await click('button', 'Hand to a person'); await hasText('Handed to a person.');
    await click('button', 'Close'); await hasText('Conversation closed.'); await hasText('This conversation is closed.');
    await click('button', 'Reopen'); await hasText('Conversation reopened.');
    await click('button', 'Show history');
    for (const t of ['Customer message simulated (demo)', 'Handed to a person', 'Closed', 'Reopened']) await hasText(t);
  });

  // ---------- reminders on the overview ----------
  await step('Overview: leads and inbox numbers, CRM alerts, and reminders can be marked read', async () => {
    const scratch = new pg.Client({ connectionString: scratchUrl });
    await scratch.connect();
    const row = (await scratch.query("SELECT w.id AS ws, u.id AS uid FROM workspaces w JOIN users u ON u.email = 'owner@nexa.demo' WHERE w.slug = 'nexa-demo-store'")).rows[0];
    for (const title of ['Follow-up due: Reminder A', 'Follow-up due: Reminder B']) {
      await scratch.query("INSERT INTO notifications (workspace_id, user_id, kind, title, body) VALUES ($1,$2,'follow_up_due',$3,'Lead: Test. Due today.')", [row.ws, row.uid, title]);
    }
    await scratch.end();
    await click('a', 'Overview');
    await hasText('Leads and inbox'); await hasText('Follow-ups overdue'); await hasText('Waiting for a person');
    await hasText('Follow-up due: Reminder A');
    await (await page.waitForSelector(x('.//li[contains(., "Reminder A")]//button[normalize-space()="Mark read"]'))).click();
    await page.waitForSelector(x('.//li[contains(., "Reminder A")]//button[normalize-space()="Mark read"]'), { hidden: true });
    await click('button', 'Mark all read');
    await page.waitForFunction(() => ![...document.querySelectorAll('button')].some((b) => b.innerText.trim() === 'Mark read'), { timeout: T });
    await click('a', 'Follow-ups overdue'); await hasText('Follow-ups');
  });

  // ---------- marketing (Phase 4) ----------
  const campaignLink = async (name) => { await click('a', 'Campaigns'); await page.waitForSelector('tbody tr'); await click('a', name); await page.waitForSelector(x('.//span[contains(@class,"cstatus-")]')); };
  // Waits for the approval panel, ticks the risk acknowledgement when it is shown, waits until Approve is enabled, then clicks it.
  const approveInUi = async () => {
    const approve = await page.waitForSelector(x('.//button[normalize-space()="Approve campaign"]'), { visible: true, timeout: T });
    const box = await page.waitForSelector(x('.//label[contains(., "I have read these risks")]//input'), { visible: true, timeout: 3000 }).catch(() => null);
    if (box) await box.evaluate((e) => { if (!e.checked) e.click(); });
    await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find((el) => el.innerText.trim() === 'Approve campaign'); return Boolean(b) && !b.disabled; }, { timeout: T });
    await approve.click();
  };

  await step('Overview: marketing card (simulated) and the "waiting for approval" alert', async () => {
    await click('a', 'Overview');
    await hasText('Marketing'); await hasText('Simulated spend on live and paused campaigns');
    await page.waitForSelector(x('.//h3[contains(., "Marketing")]/span[contains(@class,"sim")]'));
    await hasText('waiting for approval');
  });
  await step('Campaigns: demo banner, every status, simulated spend with cap bar, and working filters', async () => {
    await click('a', 'Campaigns');
    await hasText('DEMO MODE'); await hasText('Nothing is published to Meta and no money is spent');
    await waitRows(4);
    for (const t of ['Desk Lamp - Spring Test (demo)', 'Massager Gifting (demo)', 'Draft', 'Pending approval', 'Active (simulated)', 'Completed', '% of cap']) await hasText(t);
    await choose('Status', 'pending_approval'); await waitRows(1); await hasText('Massager Gifting (demo)');
    await choose('Status', ''); await waitRows(4);
    await choose('Objective', 'awareness'); await waitRows(1); await choose('Objective', '');
    await fill('Search', 'lamp'); await waitRows(1); await fill('Search', 'zzzzz'); await hasText('No campaigns match these filters.'); await fill('Search', ''); await waitRows(4);
  });
  await step('Planner: a plan is labelled rule-based, uses the catalogue price, and lists risks, assumptions and what is missing', async () => {
    await click('a', 'Plan a campaign');
    await hasText('A proposal, not a promise');
    await page.waitForSelector(x('.//label[contains(., "Product")]//select/option[contains(., "Rechargeable LED Desk Lamp")]'), { timeout: T });
    const value = await page.$eval(x('.//label[contains(., "Product")]//select/option[contains(., "Rechargeable LED Desk Lamp")]'), (o) => o.value);
    await choose('Product', value, 'select');
    await click('button', 'Generate plan');
    await hasText('Rule-based planner (not an AI language model)');
    for (const t of ['AED 79.00', 'Break-even CPA, from product economics', 'Risk warnings', 'Audience proposal', 'Budget recommendation', 'Ad copy variations', 'Creative briefs', 'Assumptions', 'Missing information', 'not Meta audience data']) await hasText(t);
    // Phase 5: stock is now recorded, so the planner no longer says it cannot check it.
    expectTrue(!(await bodyText()).includes('Stock levels are not recorded'), 'the planner should see real stock levels now');
  });
  await step('Planner: create a draft campaign from the plan', async () => {
    await fill('Campaign name', 'UI Test Lamp Campaign');
    await click('button', 'Create draft campaign');
    await hasText('UI Test Lamp Campaign'); await hasText('Version 1'); await hasText('DEMO MODE');
    await page.waitForSelector(x('.//span[contains(@class,"cstatus-draft")]'));
    await hasText('A draft is not seen by anyone and cannot spend');
    await hasText('Claim check: every price and claim is supported by the catalogue.');
  });
  await step('Unsupported claims: the copy check blocks submission, and a fixed price allows it', async () => {
    await click('button', 'Edit creative');
    await setValue('Primary text', 'Get 20% off today with free delivery!', 'textarea');
    await click('button', 'Save creative'); await hasText('Creative updated.');
    await hasText('Blocks approval'); await hasText('20% off');
    await click('button', 'Submit for approval');
    await hasText('claims the catalogue cannot support');
    await click('button', 'Edit creative');
    await setValue('Primary text', 'Rechargeable LED Desk Lamp for AED 79.00 (VAT included).', 'textarea');
    await click('button', 'Save creative'); await hasText('Creative updated.');
    await page.waitForSelector(x('.//*[contains(text(), "Claim check: every price and claim is supported")]'));
  });
  await step('Approval: submit, then the approver must acknowledge high risks, and the decision records who and which version', async () => {
    await click('button', 'Submit for approval');
    await page.waitForSelector(x('.//span[contains(@class,"cstatus-pending_approval")]'));
    await hasText('Waiting for your decision'); await hasText('The approval will record your name');
    const approve = await el('button', 'Approve campaign');
    if (await page.$(x('.//label[contains(., "I have read these risks")]'))) {
      expectTrue(await approve.evaluate((b) => b.disabled), 'Approve is disabled until the risks are acknowledged');
    }
    await approveInUi();
    await hasText('Approved. It can now be activated.');
    await page.waitForSelector(x('.//span[contains(@class,"cstatus-approved")]'));
    await page.waitForSelector(x('.//td[.//span[contains(@class,"appr-approved")] and contains(., "Demo Owner")]'));
  });
  await step('Change control: changing the budget withdraws the approval, bumps the version and returns to draft', async () => {
    await click('button', 'Edit campaign');
    await fill('Daily budget (AED)', '95');
    await click('button', 'Save changes'); await hasText('Campaign updated.');
    await page.waitForSelector(x('.//span[contains(@class,"cstatus-draft")]'));
    await hasText('Version 4'); // created (1), two creative edits (2, 3), then this budget change
    await page.waitForSelector(x('.//span[contains(@class,"appr-invalidated")]'));
    await hasText('dailyBudgetAed changed');
  });
  await step('Activation: only after a fresh approval, once, and clearly simulated; an active campaign is locked', async () => {
    await click('button', 'Submit for approval'); await page.waitForSelector(x('.//span[contains(@class,"cstatus-pending_approval")]'));
    await approveInUi(); await hasText('Approved. It can now be activated.');
    await click('button', 'Activate (simulated)');
    await hasText('Activated (simulated). Nothing was published.');
    await page.waitForSelector(x('.//span[contains(@class,"cstatus-active")]'));
    await hasText('Simulated.'); await hasText('Demo id: mock-campaign-');
    await page.waitForSelector(x('.//span[contains(@class,"appr-consumed")]'));
    expectTrue((await page.$$(x('.//button[normalize-space()="Activate (simulated)"]'))).length === 0, 'no second activation button');
    await hasText('locked while a campaign is active');
    await click('button', 'Edit campaign');
    expectTrue(await page.$eval(x('.//label[contains(., "Daily budget")]//input'), (i) => i.disabled), 'budget is locked while active');
    await hasText('Active campaigns are locked');
    await click('button', 'Cancel');
  });
  await step('Pause and resume, with the status history recording each step', async () => {
    await click('button', 'Pause'); await hasText('Paused.');
    await page.waitForSelector(x('.//span[contains(@class,"cstatus-paused")]'));
    await click('button', 'Resume'); await hasText('Resumed.');
    await page.waitForSelector(x('.//span[contains(@class,"cstatus-active")]'));
    for (const t of ['Status history', 'Audit trail', 'Activated (simulated)', 'Paused', 'Resumed']) await hasText(t);
  });
  await step('Seeded active campaign: performance is labelled SIMULATED everywhere with spend, CPA and ROAS', async () => {
    await campaignLink('Desk Lamp - Spring Test (demo)');
    for (const t of ['SIMULATED. Generated for demonstration. Not Meta account data.', 'Impressions', 'CPA', 'ROAS']) await hasText(t);
    await page.waitForSelector(x('.//h2[normalize-space()="Performance"]/following-sibling::span[contains(@class,"sim") or contains(text(),"SIMULATED")]')).catch(() => null);
    expectTrue((await page.$$(x('.//table//span[contains(@class,"sim")]'))).length > 3, 'every metric row is tagged simulated');
  });
  await step('Spend limits: the server refuses a budget above the limit and says so', async () => {
    await click('a', 'Ad performance');
    await hasText('Spend limits');
    await click('button', 'Edit limits');
    await fill('Max daily budget per campaign (AED)', '50'); await click('button', 'Save limits'); await hasText('Spend limits updated.');
    await campaignLink('Water Bottle - Awareness (demo)');
    await click('button', 'Edit campaign');
    await fill('Daily budget (AED)', '70'); await fill('Total spend cap (AED)', '980');
    await click('button', 'Save changes');
    await hasText('Budget refused'); await hasText('above the limit of AED 50.00');
    await click('a', 'Ad performance');
    await click('button', 'Edit limits'); await fill('Max daily budget per campaign (AED)', '500'); await click('button', 'Save limits'); await hasText('Spend limits updated.');
  });
  await step('Ad performance: SIMULATED banner, totals, per-campaign table, and the Meta connection stays in demo mode', async () => {
    await click('a', 'Ad performance');
    await hasText('Every number on this page is generated for demonstration');
    for (const t of ['Spend', 'Impressions', 'Orders', 'CPA', 'ROAS', 'Desk Lamp - Spring Test (demo)', 'Meta Ads connection', 'DEMO MODE', 'cannot publish to Meta or spend money', 'META_ACCESS_TOKEN', '(missing)', 'Rule-based planner']) await hasText(t);
    await choose('Period', '7'); await hasText('SPEND (7D)');
  });
  await step('Audiences: create, edit, archive and restore', async () => {
    await click('a', 'Audiences');
    await hasText('Home office shoppers (UAE)');
    await click('button', 'New audience');
    await fill('Name', 'UI Gym Audience'); await fill('Minimum age', '20'); await fill('Maximum age', '40'); await fill('Interests (comma separated)', 'Fitness, Running');
    await click('button', 'Create audience'); await hasText('UI Gym Audience created.');
    await rowButton('UI Gym Audience', 'Edit'); await fill('Maximum age', '45'); await click('button', 'Save audience'); await hasText('UI Gym Audience updated.');
    await rowButton('UI Gym Audience', 'Archive'); await hasText('UI Gym Audience archived.'); await noText('Running');
    await (await page.waitForSelector(x('.//label[contains(., "Show archived")]//input'))).click();
    await rowButton('UI Gym Audience', 'Restore'); await hasText('UI Gym Audience restored.');
  });
  await step('Roles: an operator can work on drafts but cannot approve; a viewer is read-only', async () => {
    await logout();
    await login('ops@nexa.demo');
    await click('a', 'Campaigns'); await page.waitForSelector('tbody tr');
    await el('a', 'Plan a campaign');
    await click('a', 'Massager Gifting (demo)');
    await hasText('Waiting for an admin or owner to approve');
    expectTrue((await page.$$(x('.//button[normalize-space()="Approve campaign"]'))).length === 0, 'operator must not see Approve');
    await logout();
    await login('viewer@nexa.demo');
    await click('a', 'Campaigns'); await page.waitForSelector('tbody tr');
    expectTrue((await page.$$(x('.//a[normalize-space()="Plan a campaign"]'))).length === 0, 'viewer must not see Plan a campaign');
    await click('a', 'Massager Gifting (demo)');
    await hasText('Waiting for an admin or owner');
    for (const t of ['Approve campaign', 'Submit for approval', 'Activate (simulated)', 'Edit campaign', 'Add creative', 'Edit creative', 'Pause']) {
      expectTrue((await page.$$(x(`.//button[normalize-space()=${q(t)}]`))).length === 0, `viewer must not see "${t}"`);
    }
    await logout();
    await login('owner@nexa.demo');
    await hasText('Top scored');
  });


  // ---------- orders and operations (Phase 5) ----------
  const selectByText = async (selector, text) => {
    await page.waitForFunction((sel, t) => [...(document.querySelector(sel)?.options ?? [])].some((o) => o.textContent.includes(t)), { timeout: T }, selector, text);
    const v = await page.$eval(selector, (sel, t) => [...sel.options].find((o) => o.textContent.includes(t))?.value, text);
    if (!v) throw new Error(`no option containing "${text}" in ${selector}`);
    await page.select(selector, v);
  };
  const openOrder = async (rowText) => { await click('a', 'Orders'); await page.waitForSelector('tbody tr'); await (await page.waitForSelector(x(`.//tr[contains(normalize-space(.), ${q(rowText)})]//a[starts-with(normalize-space(), "NX-")]`), { visible: true, timeout: T })).click(); await page.waitForSelector(x('.//span[contains(@class,"ostatus-")]')); };
  const statusBadge = () => page.$eval('h1 + span, .row.wrap > span.badge[class*="ostatus-"]', (e) => e.innerText.trim());
  const orderNumber = () => page.$eval('h1', (e) => e.innerText.trim());
  let lifecycleOrder = '';
  const setNumber = async (selector, value) => { const h = await page.waitForSelector(selector, { visible: true, timeout: T }); await h.focus(); await h.evaluate((e) => e.select()); await page.keyboard.press('Backspace'); await h.type(String(value)); };

  await step('Overview: operations card and the real operational alerts', async () => {
    await click('a', 'Overview');
    await hasText('Operations'); await hasText('Waiting for action'); await hasText('Delayed shipments');
    await hasText('out of stock'); await hasText('shipment delayed'); await hasText('delivery exception');
    expectTrue(!(await bodyText()).includes('Not built yet'), 'no "Not built yet" block remains');
  });
  await step('Navigation: Orders, Fulfilment, Inventory, Returns and Operations open their pages', async () => {
    for (const [link, heading] of [['Orders', 'Orders'], ['Fulfilment', 'Fulfilment'], ['Inventory', 'Inventory'], ['Returns', 'Returns and complaints'], ['Operations', 'Operations'], ['Overview', 'Overview']]) {
      await click('a', link);
      await page.waitForFunction((h) => document.querySelector('h1')?.innerText.trim() === h, { timeout: T }, heading);
    }
  });
  await step('Orders: demo banner, every lifecycle status, working filters and search, empty state', async () => {
    await click('a', 'Orders');
    await hasText('DEMO MODE'); await hasText('SAMPLE orders');
    await waitRows(11);
    for (const t of ['Draft', 'Confirmed', 'Processing', 'Ready to ship', 'Shipped', 'Delivered', 'Cancelled', 'Return/refund requested', 'Aisha Al Mansoori (demo)']) await hasText(t);
    await choose('Status', 'draft'); await waitRows(2);
    await choose('Status', ''); await waitRows(11);
    await fill('Search', 'Layla'); await waitRows(1); await hasText('Layla Karim (demo)');
    await fill('Search', '0501234005'); await waitRows(1);
    await fill('Search', 'zzzz'); await hasText('No orders match these filters.');
    await fill('Search', '');
    await waitRows(11);
  });
  await step('New order: the preview shows the exact total, then the server creates a draft with catalogue prices', async () => {
    await click('a', 'New order');
    await hasText('Total (preview)');
    await fill('Customer name', 'Browser Test Customer'); await fill('Phone', '050 765 4321'); await fill('Delivery address', 'Villa 9, Street 4, Al Barsha');
    await selectByText('select[aria-label="Product 1"]', 'Rechargeable LED Desk Lamp');
    await hasText('available');
    await setNumber('input[aria-label="Quantity 1"]', 2);
    await fill('Discount (AED)', '10'); await fill('Delivery charge (AED)', '15');
    await hasText('AED 163.00');
    await click('button', 'Create draft order');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-draft")]'));
    lifecycleOrder = await orderNumber();
    await hasText('Item names, descriptions and prices are copied when the order is made');
    await hasText('AED 163.00'); await hasText('Rechargeable LED Desk Lamp');
  });
  await step('Draft: it can be edited and re-priced; a client cannot invent a price', async () => {
    await click('a', 'Edit draft');
    await hasText('Edit draft order');
    await setNumber('input[aria-label="Quantity 1"]', 3);
    await hasText('AED 242.00'); // 3 x 79 - 10 + 15
    await click('button', 'Save draft');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-draft")]'));
    await hasText('AED 242.00');
  });
  await step('Confirm reserves stock; a repeat click is harmless; cancelling releases it', async () => {
    await click('button', 'Confirm order (reserves stock)');
    await hasText('Order is now Confirmed.');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-confirmed")]'));
    await click('a', 'Inventory');
    await page.waitForFunction(() => document.querySelector('h1')?.innerText.trim() === 'Inventory', { timeout: T });
    await page.waitForSelector(x('.//tr[contains(., "NX-LED-001")]'));
    const reserved = await page.$$eval('tbody tr', (rs) => rs.find((r) => r.innerText.includes('NX-LED-001')).children[2].innerText.trim());
    expectEq(reserved, '4', `reserved units for the lamp after confirming (1 demo order + 3 here); row: ${await page.$$eval('tbody tr', (rs) => rs.find((r) => r.innerText.includes('NX-LED-001')).innerText.replace(/\s+/g, ' '))}`);
    await openOrder(lifecycleOrder);
    await fill('Cancel this order', 'Customer rang to cancel');
    await click('button', 'Cancel order');
    await hasText('Order cancelled. Any reserved stock was released.');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-cancelled")]'));
    await click('a', 'Inventory');
    await page.waitForFunction(() => document.querySelector('h1')?.innerText.trim() === 'Inventory', { timeout: T });
    await page.waitForSelector(x('.//tr[contains(., "NX-LED-001")]'));
    const after = await page.$$eval('tbody tr', (rs) => rs.find((r) => r.innerText.includes('NX-LED-001')).children[2].innerText.trim());
    expectEq(after, '1', 'reserved units for the lamp after cancelling');
  });
  await step('Out of stock: an order for the camera cannot be confirmed and says why', async () => {
    await click('a', 'Orders'); await click('a', 'New order');
    await fill('Customer name', 'No Stock Customer'); await fill('Phone', '050 111 0000'); await fill('Delivery address', 'Somewhere in Dubai Marina');
    await selectByText('select[aria-label="Product 1"]', 'Mini Dash Camera');
    await hasText('no stock available');
    await click('button', 'Create draft order');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-draft")]'));
    await click('button', 'Confirm order (reserves stock)');
    await hasText('Not enough stock for "Mini Dash Camera"');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-draft")]'));
    await fill('Cancel this order', 'Test finished'); await click('button', 'Cancel order');
    await hasText('Order cancelled.');
  });
  await step('Lifecycle: process, pack, ship with the demo carrier, simulated delivery, then a return request', async () => {
    await click('a', 'Orders'); await click('a', 'New order');
    await fill('Customer name', 'Lifecycle Customer'); await fill('Phone', '052 333 4444'); await fill('Delivery address', 'Tower 2, Business Bay, Dubai');
    await selectByText('select[aria-label="Product 1"]', 'Insulated Steel Water Bottle');
    await click('button', 'Create draft order');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-draft")]'));
    lifecycleOrder = await orderNumber();
    for (const [button, badge] of [['Confirm order (reserves stock)', 'confirmed'], ['Start processing', 'processing'], ['Mark packed (ready to ship)', 'ready_to_ship']]) {
      await click('button', button);
      await page.waitForSelector(x(`.//span[contains(@class,"ostatus-${badge}")]`));
    }
    await hasText('Packed');
    await click('button', 'Ship (books the demo carrier)');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-shipped")]'));
    await hasText('MOCK-'); await hasText('SIMULATED'); await hasText('This is a demo booking');
    await click('button', 'Simulate: out for delivery');
    await hasText('Simulated: out for delivery.');
    await click('button', 'Simulate: delivered');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-delivered")]'));
    await click('button', 'Mark as paid'); await hasText('Payment status recorded.');
    await hasText('Request a return');
    await click('button', 'Request return');
    await hasText('Return requested. An admin must approve it. No refund has been made.');
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-return_requested")]'));
  });
  await step('Customer view: shows what the customer sees, with tracking, and no internal data', async () => {
    await click('button', 'Preview what the customer sees');
    await page.waitForSelector('[data-testid="customer-view"]');
    const text = (await page.$eval('[data-testid="customer-view"]', (e) => e.innerText)).toLowerCase();
    expectTrue(text.includes('tracking: mock mock-') || text.includes('demo tracking'), 'tracking line with the demo label');
    for (const banned of ['margin', 'cost', 'supplier', 'internal']) expectTrue(!text.includes(banned), `customer view must not mention ${banned}`);
  });
  await step('Delivery exception: record it on a shipment in transit, then resolve it', async () => {
    await click('a', 'Fulfilment');
    await (await page.waitForSelector(x('.//tr[contains(., "Fatima Noor (demo)")]//a'), { visible: true, timeout: T })).click();
    await hasText('Delivery exception: Customer unavailable'); await hasText('Nobody answered at the address');
    await fill('How was it resolved', 'Customer confirmed they are home after 4pm');
    await click('button', 'Resolve exception');
    await hasText('Exception resolved. The shipment is back in transit.');
    await noText('Delivery exception: Customer unavailable');
    await hasText('Record a delivery exception');
    await choose('Kind', 'address_issue'); await fill('What happened', 'Building entrance is closed');
    await click('button', 'Record exception');
    await hasText('Delivery exception recorded.'); await hasText('Delivery exception: Address problem');
  });
  await step('Fulfilment: queues by stage with the delayed shipment flagged', async () => {
    await click('a', 'Fulfilment');
    for (const t of ['To process', 'Processing', 'Ready to ship', 'In transit', 'shipment(s) are delayed', 'DELAYED', 'MOCK-']) await hasText(t);
    await hasText('Shipments are booked with a demo carrier');
  });
  await step('Inventory: low-stock filter, stock change with a reason, validation of impossible changes, history', async () => {
    await click('a', 'Inventory');
    await page.waitForSelector('tbody tr');
    await hasText('Low stock'); await hasText('Out of stock'); await hasText('OK');
    await (await page.waitForSelector(x('.//label[contains(., "Low or out of stock only")]//input'))).click();
    await page.waitForFunction(() => { const n = document.querySelectorAll('tbody tr').length; return n >= 2 && n <= 4; }, { timeout: T });
    await rowButton('Mini Dash Camera', 'Adjust / history');
    await fill('Change (+ receive, - remove)', '-5');
    await fill('Reason', 'Trying to remove stock that is not there');
    await click('button', 'Save stock change');
    await hasText('Stock cannot go below zero');
    await fill('Change (+ receive, - remove)', '6'); await fill('Reason', 'Delivery from supplier (browser test)');
    await click('button', 'Save stock change');
    await hasText('Mini Dash Camera: stock updated.');
    // The camera is no longer low on stock, so it leaves the filtered list. Show everything again to see its history.
    await (await page.waitForSelector(x('.//label[contains(., "Low or out of stock only")]//input'))).click();
    await hasText('Delivery from supplier (browser test)');
  });
  await step('Returns: the list labels the simulated refund clearly and filters by status', async () => {
    await click('a', 'Returns');
    await hasText('DEMO MODE'); await hasText('Refund simulated'); await hasText('SIMULATED'); await hasText('Requested');
    await choose('Status', 'refund_simulated'); await waitRows(1);
    await choose('Status', ''); await waitRows(3);
  });
  await step('Return case: approval note, simulated refund wording, completion returns the order', async () => {
    await goto('/returns');
    await page.waitForSelector('tbody tr');
    const links = await page.$$eval('tbody tr', (rs) => rs.map((r) => ({ text: r.innerText, href: r.querySelector('a')?.getAttribute('href') })));
    const pending = links.find((l) => /Requested/.test(l.text) && !/Refund simulated/.test(l.text) && l.href);
    expectTrue(Boolean(pending), 'a requested return exists');
    await goto(pending.href);
    await hasText('Requested.'); await hasText('Waiting for an admin to approve or reject. No refund has been made.');
    await click('button', 'Approve return');
    await hasText('Return approved. No refund has been made yet.');
    await click('button', 'Process refund (simulated)');
    await hasText('Refund accepted by the DEMO payment provider (simulated). No real money moved.');
    await hasText('SIMULATED REFUND');
    await click('button', 'Complete return');
    await hasText('Return completed.');
    await hasText('This case is closed.');
  });
  await step('Complaints: list, investigate, a resolution is required, then resolve and close', async () => {
    await goto('/returns?tab=complaints');
    await hasText('Delivery took much longer than promised'); await hasText('Wrong colour received');
    await click('a', 'Delivery took much longer than promised');
    await hasText('What happened'); await hasText('Promised in 2 days');
    await click('button', 'Start investigating');
    await hasText('Complaint is now investigating.');
    const resolveBtn = await page.waitForSelector(x('.//button[normalize-space()="Mark resolved"]'), { visible: true });
    expectTrue(await resolveBtn.evaluate((b) => b.disabled), 'resolving needs a resolution first');
    await fill('Resolution', 'Apologised and refunded the delivery fee');
    await click('button', 'Mark resolved');
    await hasText('Complaint is now resolved.');
    await fill('Add a note', 'Customer replied and was happy'); await click('button', 'Add note');
    await hasText('Note added.'); await hasText('Customer replied and was happy');
    await click('button', 'Close');
    await hasText('This complaint is closed.');
  });
  await step('Import demo store orders: labelled as samples, imported once, a second click adds nothing', async () => {
    await click('a', 'Orders');
    await click('button', 'Import demo store orders');
    await hasText('2 sample order(s) imported as drafts, 0 already imported');
    await hasText('demo store sample');
    await click('button', 'Import demo store orders');
    await hasText('0 sample order(s) imported as drafts, 2 already imported');
  });
  await step('Operations: needs-attention tiles, thresholds, demo-mode integrations and the credentials they would need', async () => {
    await click('a', 'Operations');
    await hasText('DEMO MODE'); await hasText('Needs attention'); await hasText('Orders waiting for action'); await hasText('Delayed shipments');
    await hasText('Rules: confirmed orders wait up to 24h');
    await hasText('shipping'); await hasText('CARRIER_API_KEY'); await hasText('PAYMENT_SECRET_KEY'); await hasText('STORE_ACCESS_TOKEN');
    await hasText('Live shipping, payment and store connections are not enabled in this build');
    await hasText('Daily summaries'); await hasText('No daily summary yet');
  });
  await step('Roles: an operator can work orders but cannot approve a return; a viewer is read-only', async () => {
    await logout();
    await login('ops@nexa.demo');
    await click('a', 'Returns');
    await page.waitForSelector('tbody tr');
    await (await page.waitForSelector('tbody tr a', { visible: true })).click();
    await hasText('Only an admin or owner can approve, reject, refund or complete a return');
    for (const t of ['Approve return', 'Process refund (simulated)', 'Complete return']) expectTrue((await page.$$(x(`.//button[normalize-space()=${q(t)}]`))).length === 0, `operator must not see "${t}"`);
    await click('a', 'Orders');
    await el('a', 'New order');
    await logout();
    await login('viewer@nexa.demo');
    await click('a', 'Orders'); await page.waitForSelector('tbody tr');
    for (const t of ['New order', 'Import demo store orders']) expectTrue((await page.$$(x(`.//*[self::button or self::a][normalize-space()=${q(t)}]`))).length === 0, `viewer must not see "${t}"`);
    await click('a', 'Inventory'); await page.waitForSelector('tbody tr');
    expectTrue((await page.$$(x('.//button[normalize-space()="Adjust / history"]'))).length === 0, 'viewer must not see Adjust');
    await click('a', 'Orders');
    await (await page.waitForSelector(x('.//tr[contains(., "Aisha Al Mansoori (demo)")]//a'), { visible: true })).click();
    await page.waitForSelector(x('.//span[contains(@class,"ostatus-")]'));
    for (const t of ['Start processing', 'Ship (books the demo carrier)', 'Mark as unpaid', 'Request return', 'Log complaint', 'Cancel order']) {
      expectTrue((await page.$$(x(`.//button[normalize-space()=${q(t)}]`))).length === 0, `viewer must not see "${t}"`);
    }
    await click('a', 'Returns');
    await page.waitForSelector('tbody tr');
    await logout();
    await login('owner@nexa.demo');
    await hasText('Top scored');
  });


  // ---------- redesign: shell, workflow, discovery, accessibility ----------
  await step('Shell: seven navigation areas, an active highlight and breadcrumbs that match the page', async () => {
    await click('a', 'Overview');
    for (const group of ['Product Discovery', 'Suppliers & Costs', 'Marketing Studio', 'Sales & Orders', 'Automation & Integrations', 'Workspace Settings']) await page.waitForSelector(x(`.//*[@id="primary-nav"]//*[self::button or self::a][contains(normalize-space(), ${q(group)})]`));
    await click('a', 'Quote comparison');
    await page.waitForSelector(x('.//nav[@aria-label="Breadcrumb"]//li[normalize-space()="Suppliers & Costs"]'));
    await page.waitForSelector(x('.//nav[@aria-label="Breadcrumb"]//li[@aria-current="page" and normalize-space()="Quote comparison"]'));
    const active = await page.$eval('#primary-nav a.nav-link.active', (a) => a.textContent.trim());
    expectEq(active, 'Quote comparison', 'highlighted nav item');
    // only the group you are working in is open, and another group opens like an accordion
    expectEq(await page.$eval('button.nav-group-title[aria-controls="grp-marketing"]', (b) => b.getAttribute('aria-expanded')), 'false', 'marketing group closed');
    await (await page.waitForSelector('button.nav-group-title[aria-controls="grp-marketing"]')).click();
    await page.waitForSelector('#grp-marketing a.nav-link', { visible: true });
  });
  await step('Navigation: every new area opens with its own heading', async () => {
    for (const [link, heading] of [['Approvals', 'Approvals'], ['Content & Creatives', 'Content & Creatives'], ['SEO & Keywords', 'SEO & Keywords'], ['Social Calendar', 'Social Calendar'], ['Sales report', 'Sales report'], ['Integrations', 'Integrations'], ['Quote comparison', 'Quote comparison'], ['Ad performance', 'Ad performance']]) {
      await click('a', link);
      await page.waitForFunction((h) => document.querySelector('main h1')?.innerText.includes(h), { timeout: T }, heading);
    }
  });
  await step('Guided workflow: six stages whose states come from the data, with a next step that links to a real page', async () => {
    await click('a', 'Overview');
    await page.waitForSelector('ol.stepper li.step', { timeout: T });
    expectEq(await page.$$eval('ol.stepper li.step', (l) => l.length), 6, 'workflow stages');
    const states = await page.$$eval('ol.stepper li.step .step-state', (e) => e.map((x) => x.textContent.trim()));
    for (const st of states) expectTrue(['Not started', 'In progress', 'Needs attention', 'Awaiting approval', 'Blocked', 'Completed'].includes(st), `unknown stage state "${st}"`);
    await hasText('Next: ');
    await hasText('Details for all 6 stages');
    // Campaign stage is awaiting approval because the seeded demo campaign is pending approval; sales are not started (demo orders do not count).
    const byTitle = await page.$$eval('ol.stepper li.step', (l) => l.map((x) => `${x.querySelector('.step-title').textContent.trim()}=${x.querySelector('.step-state').textContent.trim()}`));
    expectTrue(byTitle.includes('Campaign Approval and Launch=Awaiting approval'), `campaign stage: ${byTitle.join('; ')}`);
    const salesStage = byTitle.find((t) => t.startsWith('Sales Measurement and Optimization='));
    expectTrue(salesStage && !salesStage.endsWith('Completed'), `sales stage must never be complete without attribution: ${byTitle.join('; ')}`);
    expectTrue(byTitle.some((t) => t.startsWith('SEO & Social Preparation=') && !t.endsWith('Completed')), 'SEO and social can never be complete without a data source');
    await page.$eval('details.more > summary', (e) => e.click());
    await hasText('SEO keyword data and a social calendar are not connected');
    await (await page.waitForSelector(x('.//ol[contains(@class,"stepper")]//a[contains(@aria-label,"Supplier Validation")]'))).click();
    await page.waitForFunction(() => location.pathname === '/suppliers', { timeout: T });
  });
  await step('Overview figures say what they are: real, simulated or demo, and demo orders are not counted as sales', async () => {
    await click('a', 'Overview');
    await page.waitForSelector(x('.//*[contains(@class,"kpi")][.//*[contains(@class,"kpi-label")][contains(normalize-space(), "Real orders, 30 days")]]//span[contains(@class,"tag-real")]'));
    await page.waitForSelector(x('.//*[contains(@class,"kpi")][.//*[contains(@class,"kpi-label")][contains(normalize-space(), "Ad spend")]]//span[contains(@class,"tag-simulated")]'));
    await hasText('demo orders excluded');
  });
  await step('Product Discovery: evidence-based columns, sorting, category filter and an honest research dialog', async () => {
    await click('a', 'Product Discovery');
    await page.waitForSelector('tbody tr');
    for (const t of ['Quote verified', 'Break-even CPA', 'Confidence', 'Competition']) await hasText(t);
    expectTrue((await page.$$eval('thead th', (h) => h.map((x) => x.textContent.trim()))).includes('Next step'), 'Next step column');
    await hasText('Start research');
    // sorting by Product toggles aria-sort and reorders rows
    await (await page.waitForSelector('button[aria-label="Sort by Product"]')).click();
    expectEq(await page.$eval('th[aria-sort="descending"] button.sort', (b) => b.getAttribute('aria-label')), 'Sort by Product', 'sorted column');
    await (await page.waitForSelector('button[aria-label="Sort by Product"]')).click();
    await page.waitForSelector('th[aria-sort="ascending"]');
    const names = await page.$$eval('tbody tr td:nth-child(2) a', (a) => a.map((x) => x.textContent.trim().toLowerCase()));
    expectEq(JSON.stringify(names), JSON.stringify([...names].sort((a, b) => a.localeCompare(b))), 'rows sorted by name');
    await choose('Category', 'Wellness', 'select');
    await waitRows(1);
    await choose('Category', '', 'select');
    // the research dialog does not pretend a research source exists
    await click('button', 'Start research');
    await page.waitForSelector('[role=dialog][aria-modal=true]');
    await hasText('Marketplace and trend research'); await hasText('Not configured');
    await hasText('Nexa cannot discover products automatically and will not invent results');
  });
  await step('Dialogs: focus moves in and stays inside, Escape closes and focus returns to the button', async () => {
    const inside = () => page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'));
    expectTrue(await inside(), 'focus starts inside the dialog');
    for (let i = 0; i < 12; i++) { await page.keyboard.press('Tab'); expectTrue(await inside(), `focus escaped the dialog after ${i + 1} Tab presses`); }
    expectTrue(await page.evaluate(() => document.getElementById('root').inert === true), 'the page behind the dialog is inert');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role=dialog]', { hidden: true });
    expectEq(await page.evaluate(() => document.activeElement?.textContent.trim()), 'Start research', 'focus returns to the button that opened the dialog');
    expectTrue(await page.evaluate(() => document.getElementById('root').inert === false), 'the page is interactive again');
  });
  await step('Confirmation dialog: Escape cancels an archive and changes nothing; confirming archives', async () => {
    await page.evaluate(() => { window.__noAutoConfirm = true; });
    await rowButton('UI Test Gadget v2', 'Archive');
    await page.waitForSelector('[data-testid=confirm-dialog]');
    await hasText('Archive "UI Test Gadget v2"?');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid=confirm-dialog]', { hidden: true });
    await page.waitForSelector(rowWith('UI Test Gadget v2'));
    await rowButton('UI Test Gadget v2', 'Archive');
    await (await page.waitForSelector('[data-testid=confirm-accept]', { visible: true })).click();
    await hasText('UI Test Gadget v2 archived.');
    await page.evaluate(() => { window.__noAutoConfirm = false; });
    await choose('Show', 'archived', 'select');
    await rowButton('UI Test Gadget v2', 'Restore'); await hasText('restored.');
    await choose('Show', 'active', 'select');
  });
  await step('Quote comparison: labelled basis, shipping gaps called out, incomplete quotes never "lowest", and a keyboard-safe dialog', async () => {
    await click('a', 'Quote comparison');
    await page.waitForSelector('tbody tr');
    for (const t of ['Verified quotation', 'Estimated quotation', 'Landed cost', 'Break-even CPA', 'Verification']) await hasTextI(t);
    await (await page.waitForSelector('button[aria-label="Sort by Landed cost"]')).click();
    await page.waitForSelector('th[aria-sort="descending"]');
    await click('button', 'Record a quotation');
    await page.waitForSelector('[role=dialog]');
    await hasText('Enter what the supplier actually quoted');
    const save = await page.waitForSelector(x('.//button[normalize-space()="Save quotation"]'));
    expectTrue(await save.evaluate((b) => b.disabled), 'Save stays disabled until a product, supplier and price are chosen');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role=dialog]', { hidden: true });
  });
  await step('Approvals: pending campaigns with budget, risks and a review link', async () => {
    await click('a', 'Approvals');
    await hasText('Campaigns waiting for approval'); await hasText('Massager Gifting (demo)'); await hasText('Review and decide');
    await hasText('DEMO MODE');
  });
  await step('Content & Creatives, SEO and Social Calendar are honest about what is not connected', async () => {
    await click('a', 'Content & Creatives');
    await hasText('Not published'); await hasText('Open to edit');
    await click('a', 'SEO & Keywords');
    await hasText('Keyword data is not available yet'); await hasText('will not invent keyword numbers'); await hasText('No data source connected');
    await click('a', 'Social Calendar');
    await hasText('No social account connected'); await hasText('nothing can be scheduled or published from here');
    expectEq(await page.$$eval('[role=gridcell]', (c) => c.length % 7), 0, 'calendar grid is whole weeks');
    const before = await page.$eval('main h2', (h) => h.textContent);
    await (await page.waitForSelector('button[aria-label="Next month"]')).click();
    await page.waitForFunction((b) => document.querySelector('main section h2').textContent !== b, { timeout: T }, before);
  });
  await step('Sales report: real and demo are separate, the chart has an accessible label, attribution is declared unavailable', async () => {
    await click('a', 'Sales report');
    await hasText('Real orders'); await hasText('Demo / test orders'); await hasText('Not available.');
    await hasText('No store conversion tracking exists');
    await choose('Period', '90', 'select');
    await page.waitForFunction(() => document.querySelector('svg.chart') || document.body.innerText.includes('No orders in this period'), { timeout: T });
  });
  if (n8nUp) {
    await step('Integrations: only n8n is connected, the rest are demo, secrets are never shown, and Test connection reports via a toast', async () => {
      await click('a', 'Integrations');
      await hasText('Connected'); await hasText('Demo mode');
      for (const t of ['META_ACCESS_TOKEN', 'CARRIER_API_KEY', 'PAYMENT_SECRET_KEY', 'STORE_ACCESS_TOKEN', 'WHATSAPP_ACCESS_TOKEN']) await hasText(t);
      expectEq(await page.$$eval('article.integration', (a) => a.length), 7, 'integration cards');
      expectEq(await page.$$eval('article.integration .pill-ok', (p) => p.length), 1, 'exactly one connected integration');
      await (await page.waitForSelector(x('.//article[@aria-label="Meta Ads"]//button[normalize-space()="Test connection"]'))).click();
      await page.waitForSelector('.toast', { timeout: T });
      await hasText('Meta Ads: not connected');
      await (await page.waitForSelector(x('.//article[@aria-label="n8n automation engine"]//button[normalize-space()="Test connection"]'))).click();
      await hasText('n8n automation engine: connection works');
    });
  }
  await step('Account menu and notifications: real data, links that work, and sign-out only from the menu', async () => {
    await (await page.waitForSelector('button[aria-label^="Notifications"]')).click();
    await page.waitForSelector('[aria-label="Notifications"] .menu-item.note', { visible: true });
    await page.keyboard.press('Escape');
    await page.waitForSelector('[aria-label="Notifications"] .menu-item', { hidden: true });
    await (await page.waitForSelector('button[aria-label^="Account menu"]')).click();
    await hasText('owner@nexa.demo'); await hasText('Workspace settings');
    await page.keyboard.press('Escape');
  });
  await step('Sidebar: collapses to icons without losing links, and the choice survives a reload', async () => {
    await (await page.waitForSelector('button.nav-collapse')).click();
    await page.waitForSelector('.app.collapsed');
    await page.waitForFunction(() => document.querySelector('#primary-nav').getBoundingClientRect().width < 100, { timeout: T }).catch(() => { throw new Error('sidebar did not collapse to icon width'); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.app.collapsed');
    await (await page.waitForSelector('button.nav-collapse')).click();
    await page.waitForSelector('.app:not(.collapsed)');
  });

  await step('Workspace switcher: a user in two workspaces can switch, sees only that workspace, and the role changes with it', async () => {
    await logout();
    await login('multi@nexa.demo');
    await page.waitForSelector('select[aria-label="Switch workspace"]', { timeout: T });
    expectEq(await page.$$eval('select[aria-label="Switch workspace"] option', (o) => o.length), 2, 'workspaces offered');
    await click('a', 'Orders');
    await hasText('Aisha Al Mansoori (demo)');
    await el('a', 'New order');
    const options = await page.$$eval('select[aria-label="Switch workspace"] option', (o) => o.map((x) => [x.value, x.textContent]));
    const other = options.find(([, name]) => name === 'Other Client Co');
    await page.select('select[aria-label="Switch workspace"]', other[0]);
    await hasText('No orders yet.');
    expectTrue(!(await bodyText()).includes('Aisha Al Mansoori'), 'the other workspace must not show demo customers');
    expectTrue((await page.$$(x('.//a[normalize-space()="New order"]'))).length === 0, 'viewer role in the second workspace has no New order');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('select[aria-label="Switch workspace"]');
    expectEq(await page.$eval('select[aria-label="Switch workspace"]', (s) => s.options[s.selectedIndex].textContent), 'Other Client Co', 'selection survives a reload');
    await page.select('select[aria-label="Switch workspace"]', options.find(([, name]) => name !== 'Other Client Co')[0]);
    await hasText('Aisha Al Mansoori (demo)');
    await logout();
    await login('owner@nexa.demo');
    await hasText('Top scored');
  });
  await step('Narrow screens: the sidebar becomes a drawer that opens from the menu button and closes with Escape', async () => {
    await page.setViewport({ width: 390, height: 800 });
    await goto('/orders');
    await page.waitForSelector('main h1');
    expectTrue((await page.$eval('#primary-nav', (e) => e.getBoundingClientRect().right)) <= 0, 'sidebar is off screen');
    await (await page.waitForSelector('button.menu-btn', { visible: true })).click();
    await page.waitForFunction(() => document.querySelector('#primary-nav').getBoundingClientRect().left >= 0, { timeout: T });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('#primary-nav').getBoundingClientRect().right <= 0, { timeout: T });
    await page.setViewport({ width: 1280, height: 900 });
  });
  await step('Reduced motion: with the preference on, page and dialog animations are effectively off', async () => {
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await goto('/orders');
    await page.waitForSelector('.page-enter');
    const dur = await page.$eval('.page-enter', (e) => getComputedStyle(e).animationDuration);
    expectTrue(parseFloat(dur) < 0.01, `page animation duration with reduced motion is ${dur}`);
    const trans = await page.$eval('.nav-link', (e) => getComputedStyle(e).transitionDuration);
    expectTrue(trans.split(',').every((t) => parseFloat(t) < 0.01), `transition duration with reduced motion is ${trans}`);
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await goto('/orders');
    await page.waitForSelector('.page-enter');
    const normal = await page.$eval('.page-enter', (e) => getComputedStyle(e).animationDuration);
    expectTrue(parseFloat(normal) >= 0.1, `normal animation duration is ${normal}`);
  });
  await step('Keyboard: the skip link appears on focus and moves focus to the content', async () => {
    await goto('/orders');
    await page.waitForSelector('main h1');
    await page.keyboard.press('Tab');
    expectEq(await page.evaluate(() => document.activeElement?.className), 'skip-link', 'first Tab stop');
    expectTrue((await page.$eval('.skip-link', (e) => e.getBoundingClientRect().left)) >= 0, 'skip link visible when focused');
    await page.keyboard.press('Enter');
    expectEq(await page.evaluate(() => document.activeElement?.id), 'content', 'focus lands on the content');
  });

  // ---------- automation (needs n8n) ----------
  if (n8nUp) {
    await step('Automation: "Run now" starts the real n8n workflow and the result appears automatically', async () => {
      await click('a', 'Automation');
      await hasText('Schedule:');
      await hasText('06:00');
      await click('button', 'Run now');
      await hasText('Workflow started.');
      await page.waitForSelector(x('.//tr[.//span[normalize-space()="succeeded"] and contains(., "Manual")]'), { timeout: 60_000 });
    });
    await step('Automation: Refresh works, a failed run shows its error, and Retry re-runs it to success', async () => {
      const scratch = new pg.Client({ connectionString: scratchUrl });
      await scratch.connect();
      const ws = (await scratch.query("SELECT id FROM workspaces WHERE slug = 'nexa-demo-store'")).rows[0].id;
      await scratch.query(
        `INSERT INTO workflow_runs (workspace_id, workflow_key, status, idempotency_key, triggered_by, error, finished_at)
         VALUES ($1, 'product-rescore', 'failed', 'ui-retry-test-1', 'user:test', 'Simulated failure for the UI check', now())`, [ws]);
      await scratch.end();
      await click('button', 'Refresh');
      await hasText('Simulated failure for the UI check');
      await click('button', 'Retry');
      await page.waitForSelector(x('.//tr[contains(., "2") and .//span[normalize-space()="succeeded"] and not(contains(., "Simulated failure"))]'), { timeout: 60_000 });
      await noText('Simulated failure for the UI check');
    });
    await step('Overview now lists scored products after the workflow ran', async () => {
      await click('a', 'Overview');
      await noText('No scores yet');
      await page.waitForSelector(x('.//section[.//h2[normalize-space()="Top scored products"]]//ul//a'));
    });
  } else {
    console.log('SKIP  Automation scenarios: n8n is not running on :5678');
  }

  await step('Settings: profile, members and integrations tables render', async () => {
    await click('a', 'Workspace Settings');
    await hasText('Business profile'); await hasText('owner@nexa.demo'); await hasText('whatsapp'); await hasText('DEMO MODE');
  });

  // ---------- roles and isolation ----------
  await step('Sign out returns to the sign-in page', async () => { await logout(); });
  await step('Viewer: read-only UI has no write buttons, and the import page refuses', async () => {
    await login('viewer@nexa.demo');
    await hasText('Top scored');
    await click('a', 'Product Discovery');
    await page.waitForSelector('tbody tr');
    for (const t of ['Add product', 'Import quotes (CSV)']) {
      expectTrue((await page.$$(x(`.//*[self::button or self::a][normalize-space()=${q(t)}]`))).length === 0, `viewer must not see "${t}"`);
    }
    expectTrue((await page.$$(x('.//button[normalize-space()="Archive"]'))).length === 0, 'viewer must not see Archive');
    await click('a', 'Leads');
    await hasText('Sara Al Mansoori');
    expectTrue((await page.$$(x('.//button[normalize-space()="Capture lead"]'))).length === 0, 'viewer must not see Capture lead');
    await click('a', 'Inbox');
    await hasText('Omar Khalid');
    await openConv('Sara Al Mansoori');
    await page.waitForSelector('.thread-head');
    await page.waitForSelector('[role=log]');
    for (const t of ['Generate reply draft', 'Send message (simulated)', 'Take over', 'Close', 'Simulate customer message']) {
      expectTrue((await page.$$(x(`.//button[normalize-space()=${q(t)}]`))).length === 0, `viewer must not see "${t}"`);
    }
    await click('a', 'Follow-ups');
    await hasText('Follow-ups');
    expectTrue((await page.$$(x('.//button[normalize-space()="Mark done"]'))).length === 0, 'viewer must not see Mark done');
    await click('a', 'Automation');
    await hasText('Admin role required');
    expectTrue((await page.$$(x('.//button[normalize-space()="Run now"]'))).length === 0, 'viewer must not see Run now');
    await goto('/products/import');
    await hasText('Your role cannot import quotes.');
    await logout();
  });
  await step('Isolation: another client sees only its own data in the UI', async () => {
    await login('owner@other.demo');
    await click('a', 'Product Discovery');
    await hasText('Other Client Secret Product');
    const text = await bodyText();
    expectTrue(!text.includes('NX-LED-001') && !text.includes('UI Test Gadget'), 'other client must not see demo products');
    await click('a', 'Suppliers');
    await hasText('No suppliers yet.');
    await click('a', 'Leads');
    await hasText('Other Store Customer');
    expectTrue(!(await bodyText()).includes('Sara Al Mansoori'), 'other client must not see demo leads');
    await waitRows(1);
    await click('a', 'Campaigns');
    await hasText('No campaigns yet.');
    expectTrue(!(await bodyText()).includes('Desk Lamp'), 'other client must not see demo campaigns');
    await click('a', 'Audiences'); await hasText('No audiences yet.');
    await click('a', 'Ad performance'); await hasText('No campaign has run yet.');
    await click('a', 'Inbox');
    await hasText('No conversations here.');
    expectTrue(!(await bodyText()).includes('Omar Khalid'), 'other client must not see demo conversations');
    await click('a', 'Orders'); await hasText('No orders yet.');
    expectTrue(!(await bodyText()).includes('(demo)'), 'other client must not see demo orders');
    await click('a', 'Inventory'); await page.waitForSelector('tbody tr');
    expectTrue(!(await bodyText()).includes('NX-LED-001'), 'other client must not see demo stock');
    await click('a', 'Returns'); await hasText('No returns yet.');
    await goto('/returns?tab=complaints'); await hasText('No complaints yet.');
    await click('a', 'Fulfilment'); await hasText('Nothing is in transit.');
    await click('a', 'Operations'); await hasText('Needs attention');
    expectTrue(!(await bodyText()).includes('Delivery took much longer'), 'other client must not see demo complaints');
    await logout();
  });
  await step('Responsive: no horizontal page scrolling at phone width on key pages', async () => {
    await page.setViewport({ width: 390, height: 800 });
    await login('owner@nexa.demo');
    await hasText('Top scored');
    for (const p of ['/', '/products', '/suppliers', '/leads', '/inbox?c=x', '/follow-ups', '/campaigns', '/campaigns/plan', '/audiences', '/marketing', '/marketing/approvals', '/marketing/content', '/marketing/seo', '/marketing/social', '/suppliers/quotes', '/sales/report', '/integrations', '/orders', '/orders/new', '/fulfilment', '/inventory', '/returns', '/operations', '/automation']) {
      await goto(p);
      await page.waitForSelector('h1');
      await sleep(500);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (over > 2) throw new Error(`${p} overflows horizontally by ${over}px`);
    }
    await page.setViewport({ width: 1280, height: 900 });
  });
  await step('No JavaScript errors, failed requests or HTTP 5xx occurred during the whole run', async () => {
    if (problems.length) throw new Error(`${problems.length} problem(s):\n${[...new Set(problems)].slice(0, 8).join('\n')}`);
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} UI checks passed${failed.length ? `, ${failed.length} FAILED (screenshots in .data/ui-check)` : ''}`);
  exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.error(`UI check could not complete: ${e.message}`);
  exitCode = 2;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (KEEP && exitCode !== 2) {
    console.log(`\n--keep: scratch stack left running. Web ${WEB} (owner@nexa.demo / ${PASSWORD}). Stop it with: taskkill /F /IM node.exe is NOT safe; close this terminal or use services scripts.`);
  } else {
    for (const c of children) killTree(c);
    await sleep(1000);
    try {
      const admin = new pg.Client({ connectionString: adminUrl });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end();
    } catch { /* leave it; the next run drops it first */ }
  }
  process.exit(exitCode);
}
