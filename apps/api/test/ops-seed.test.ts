import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedOpsDemo } from '../src/db/seedOps.js';
import { migrate } from '../src/db/migrate.js';
import { runOpsAlerts } from '../src/services/operations.js';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string;
let ws: string;
const api = (p: string) => `/api/w/${ws}${p}`;
const get = async (url: string, token = owner) => (await t.app.inject({ method: 'GET', url: api(url), headers: t.auth(token) })).json();
const q = async (sql: string, args: unknown[] = []) => (await t.db.query(sql, args)).rows;

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  ws = t.seed.workspaces.demo;
  expect((await seedOpsDemo(t.db, t.seed)).created).toBe(true);
});
afterAll(() => t.close());

describe('operations demo data', () => {
  it('is idempotent and leaves the other workspace alone', async () => {
    expect((await seedOpsDemo(t.db, t.seed)).created).toBe(false);
    expect((await q('SELECT count(*)::int n FROM orders WHERE workspace_id = $1', [ws]))[0].n).toBe(11);
    expect((await q('SELECT count(*)::int n FROM orders WHERE workspace_id = $1', [t.seed.workspaces.other]))[0].n).toBe(0);
    expect((await q('SELECT count(*)::int n FROM inventory_items WHERE workspace_id = $1', [t.seed.workspaces.other]))[0].n).toBe(0);
  });

  it('covers every lifecycle stage, and every customer is marked demo', async () => {
    const { orders } = await get('/orders?limit=100');
    const by = (s: string) => orders.filter((o: { status: string }) => o.status === s).length;
    expect({ draft: by('draft'), confirmed: by('confirmed'), processing: by('processing'), ready: by('ready_to_ship'), shipped: by('shipped'), delivered: by('delivered'), cancelled: by('cancelled'), returnRequested: by('return_requested') })
      .toEqual({ draft: 2, confirmed: 1, processing: 1, ready: 1, shipped: 2, delivered: 1, cancelled: 1, returnRequested: 2 });
    for (const o of orders) expect(o.customer.name).toContain('(demo)');
  });

  it('stock is consistent: reserved equals what open orders hold, and on hand equals the movement ledger', async () => {
    const inv = await q('SELECT product_id, on_hand, reserved FROM inventory_items WHERE workspace_id = $1', [ws]);
    expect(inv).toHaveLength(5);
    for (const row of inv) {
      const held = (await q(
        `SELECT coalesce(sum(i.quantity),0)::int n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.workspace_id = $1 AND i.product_id = $2 AND o.status IN ('confirmed','processing','ready_to_ship')`, [ws, row.product_id]))[0].n;
      expect(row.reserved, 'reserved').toBe(held);
      const ledger = (await q(
        `SELECT coalesce(sum(CASE WHEN kind = 'ship' THEN -quantity WHEN kind IN ('receive','adjust','count','return_restock') THEN quantity ELSE 0 END),0)::int n FROM inventory_movements WHERE workspace_id = $1 AND product_id = $2`, [ws, row.product_id]))[0].n;
      expect(row.on_hand, 'on hand').toBe(ledger);
      expect(row.reserved).toBeLessThanOrEqual(row.on_hand);
    }
    const { items } = await get('/inventory');
    const bySku = (sku: string) => items.find((i: { sku: string }) => i.sku === sku);
    expect(bySku('NX-MSG-003')).toMatchObject({ lowStock: true, outOfStock: false });
    expect(bySku('NX-CAM-005')).toMatchObject({ lowStock: true, outOfStock: true, onHand: 0 });
    expect(bySku('NX-BTL-002').lowStock).toBe(false);
  });

  it('shipments and refunds are visibly simulated, and nothing claims to be real', async () => {
    const shipments = await q('SELECT delivery_mode, tracking_number FROM shipments WHERE workspace_id = $1 AND tracking_number IS NOT NULL', [ws]);
    expect(shipments.length).toBeGreaterThanOrEqual(5);
    for (const s of shipments) { expect(s.delivery_mode).toBe('simulated'); expect(s.tracking_number).toMatch(/^MOCK-/); }
    const refunds = await q(`SELECT refund_reference, refund_delivery, status FROM returns WHERE workspace_id = $1 AND refund_reference IS NOT NULL`, [ws]);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ refund_delivery: 'simulated', status: 'refund_simulated' });
    expect(refunds[0].refund_reference).toMatch(/^SIMULATED-REFUND-/);
    const mode = await q(`SELECT provider, mode FROM integration_status WHERE workspace_id = $1 AND provider IN ('shipping','payment','store') ORDER BY provider`, [ws]);
    expect(mode).toEqual([{ provider: 'payment', mode: 'mock' }, { provider: 'shipping', mode: 'mock' }, { provider: 'store', mode: 'mock' }]);
  });

  it('the dashboard has something real to show: delayed shipment, exception, waiting orders, open complaints, a pending return', async () => {
    const s = await get('/operations/summary', viewer);
    expect(s.fulfilment.delayed).toBeGreaterThanOrEqual(1);
    expect(s.fulfilment.exceptions).toBe(1);
    expect(s.orders.awaitingAction).toBeGreaterThanOrEqual(1);
    expect(s.complaints).toMatchObject({ open: 2, overdue: 1, highSeverity: 1 });
    expect(s.returns).toMatchObject({ awaitingDecision: 1, refundSimulated: 1 });
    expect(s.inventory).toMatchObject({ lowStock: 2, outOfStock: 1 });
    expect(s.providers).toEqual({ shipping: 'mock', payment: 'mock', store: 'mock' });
  });

  it('the first alert run announces the demo problems, once', async () => {
    const first = await runOpsAlerts(t.db, ws, new Date());
    expect(first.errors).toEqual([]);
    for (const kind of ['low_stock', 'delayed_shipment', 'shipment_exception', 'order_awaiting_action', 'complaint_unresolved', 'return_pending']) {
      expect(first.byKind[kind], kind).toBeGreaterThanOrEqual(1);
    }
    const second = await runOpsAlerts(t.db, ws, new Date());
    expect(second.notifications).toBe(0);
  });

  it('the overview shows operations and no longer lists anything as "not built yet"', async () => {
    const ov = await get('/overview');
    expect(ov.plannedModules).toEqual([]);
    expect(ov.operations.orders.open).toBeGreaterThan(0);
    const messages = ov.alerts.map((a: { message: string }) => a.message).join(' | ');
    expect(messages).toMatch(/out of stock/);
    expect(messages).toMatch(/shipment\(s\) are delayed/);
    expect(messages).toMatch(/delivery exception/);
  });

  it('the demo returns and complaints tell a consistent story', async () => {
    const { returns } = await get('/returns');
    expect(returns.map((r: { status: string }) => r.status).sort()).toEqual(['refund_simulated', 'requested']);
    const { complaints } = await get('/complaints');
    expect(complaints.map((c: { status: string }) => c.status).sort()).toEqual(['open', 'open', 'resolved']);
  });
});

describe('migration 006 is reversible', () => {
  it('rolls back cleanly, leaves earlier phases untouched, and re-applies', async () => {
    const downSql = await readFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/rollback/006_orders_operations.down.sql'), 'utf8');
    const count = async (table: string) => (await t.db.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n as number;
    const before = { products: await count('products'), leads: await count('leads'), audit: await count('audit_events'), notifications: (await t.db.query(`SELECT count(*)::int n FROM notifications WHERE kind NOT IN ('low_stock','delayed_shipment','shipment_exception','order_awaiting_action','complaint_unresolved','return_pending','daily_summary')`)).rows[0].n };
    expect(await count('orders')).toBe(11);

    await t.db.query(downSql);
    const tables = (await t.db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")).rows.map((r) => r.table_name as string);
    for (const gone of ['orders', 'order_items', 'order_counters', 'inventory_items', 'inventory_movements', 'shipments', 'returns', 'return_items', 'complaints', 'ops_events', 'daily_summaries']) expect(tables).not.toContain(gone);
    for (const kept of ['products', 'leads', 'conversations', 'notifications', 'workflow_runs', 'campaigns', 'audiences']) expect(tables).toContain(kept);
    const cols = (await t.db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'notifications'")).rows.map((r) => r.column_name);
    expect(cols).not.toContain('entity_type');
    expect(await count('products')).toBe(before.products);
    expect(await count('leads')).toBe(before.leads);
    expect(await count('audit_events')).toBe(before.audit);
    expect((await t.db.query(`SELECT count(*)::int n FROM notifications`)).rows[0].n).toBe(before.notifications);
    expect(await count('campaigns')).toBeGreaterThanOrEqual(0);
    expect((await t.db.query("SELECT name FROM schema_migrations WHERE name = '006_orders_operations.sql'")).rowCount).toBe(0);

    const applied = await migrate(t.db);
    expect(applied).toEqual(['006_orders_operations.sql']);
    expect(await count('orders')).toBe(0); // order data is gone after a rollback, as the script warns
    expect(await count('order_counters')).toBe(2); // counters are re-created for every workspace
  });
});
