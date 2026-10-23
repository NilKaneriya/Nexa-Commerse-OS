import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, PASSWORD, type TestCtx } from './helpers.js';

let t: TestCtx;
let ownerTok: string, viewerTok: string, otherTok: string;
let demoWs: string, otherWs: string, demoProductId: string, otherProductId: string;

beforeAll(async () => {
  t = await createTestCtx();
  ownerTok = await t.login('owner@nexa.demo');
  viewerTok = await t.login('viewer@nexa.demo');
  otherTok = await t.login('owner@other.demo');
  demoWs = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;
  demoProductId = (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku = 'NX-LED-001'", [demoWs])).rows[0].id;
  otherProductId = (await t.db.query('SELECT id FROM products WHERE workspace_id = $1', [otherWs])).rows[0].id;
});
afterAll(() => t.close());

const get = (url: string, token?: string) => t.app.inject({ method: 'GET', url, headers: token ? t.auth(token) : {} });

describe('authentication', () => {
  it('rejects wrong password and unknown email with the same message', async () => {
    const bad = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@nexa.demo', password: 'wrong-password' } });
    const unknown = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'nobody@nexa.demo', password: PASSWORD } });
    expect(bad.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(bad.json().message).toBe(unknown.json().message);
  });

  it('validates the login body', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'not-an-email', password: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
  });

  it('requires a token on workspace routes and rejects forged tokens', async () => {
    expect((await get(`/api/w/${demoWs}/products`)).statusCode).toBe(401);
    expect((await get(`/api/w/${demoWs}/products`, 'not.a.jwt')).statusCode).toBe(401);
  });

  it('returns the signed-in user and their workspaces only', async () => {
    const me = (await get('/api/me', otherTok)).json();
    expect(me.workspaces.map((w: { id: string }) => w.id)).toEqual([otherWs]);
  });

  it('rate-limits repeated failed logins', async () => {
    let last = 0;
    for (let i = 0; i < 7; i++) {
      last = (await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'nobody2@nexa.demo', password: 'wrong-password' } })).statusCode;
    }
    expect(last).toBe(429);
  });
});

describe('cross-workspace isolation', () => {
  it('hides another workspace from non-members (404, not 403)', async () => {
    for (const path of ['products', 'suppliers', 'overview', 'settings', 'automation/workflows']) {
      const res = await get(`/api/w/${demoWs}/${path}`, otherTok);
      expect(res.statusCode, path).toBe(404);
    }
  });

  it('cannot read a product from another workspace by id', async () => {
    expect((await get(`/api/w/${demoWs}/products/${demoProductId}`, otherTok)).statusCode).toBe(404);
    expect((await get(`/api/w/${otherWs}/products/${demoProductId}`, otherTok)).statusCode).toBe(404);
    expect((await get(`/api/w/${otherWs}/products/${demoProductId}/economics`, otherTok)).statusCode).toBe(404);
  });

  it('list endpoints never leak rows across workspaces', async () => {
    const mine = (await get(`/api/w/${otherWs}/products`, otherTok)).json().products;
    expect(mine.map((p: { sku: string }) => p.sku)).toEqual(['OTHER-001']);
    const demo = (await get(`/api/w/${demoWs}/products`, ownerTok)).json().products;
    expect(demo.some((p: { id: string }) => p.id === otherProductId)).toBe(false);
  });

  it('cannot write into another workspace or trigger its workflows', async () => {
    const supplierId = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 LIMIT 1', [demoWs])).rows[0].id;
    const quote = { supplierId, unitPrice: 1, currency: 'USD', fxToAed: 3.67 };
    const q = await t.app.inject({ method: 'POST', url: `/api/w/${demoWs}/products/${demoProductId}/quotes`, headers: t.auth(otherTok), payload: quote });
    expect(q.statusCode).toBe(404);
    const run = await t.app.inject({
      method: 'POST', url: `/api/w/${demoWs}/automation/workflows/product-rescore/run`,
      headers: { ...t.auth(otherTok), 'idempotency-key': 'attack-attempt-1' },
    });
    expect(run.statusCode).toBe(404);
    expect(t.engine.calls).toHaveLength(0);
  });

  it('cannot attach a supplier from another workspace to a quote', async () => {
    const otherSupplier = (await t.db.query(
      "INSERT INTO suppliers (workspace_id, name, country) VALUES ($1,'Other Supplier','China') RETURNING id", [otherWs])).rows[0].id;
    const res = await t.app.inject({
      method: 'POST', url: `/api/w/${demoWs}/products/${demoProductId}/quotes`, headers: t.auth(ownerTok),
      payload: { supplierId: otherSupplier, unitPrice: 1, currency: 'USD', fxToAed: 3.67 },
    });
    expect(res.statusCode).toBe(404);
  });

  it('is enforced by the database too: composite foreign keys block cross-workspace rows', async () => {
    const supplierId = (await t.db.query('SELECT id FROM suppliers WHERE workspace_id = $1 LIMIT 1', [demoWs])).rows[0].id;
    await expect(
      t.db.query(
        `INSERT INTO supplier_quotes (workspace_id, product_id, supplier_id, unit_price, currency, fx_to_aed)
         VALUES ($1,$2,$3,1,'AED',1)`, [otherWs, demoProductId, supplierId]),
    ).rejects.toThrow(/foreign key/i);
  });

  it('rejects malformed workspace ids', async () => {
    expect((await get('/api/w/not-a-uuid/products', ownerTok)).statusCode).toBe(404);
  });
});

describe('role permissions', () => {
  it('viewer can read but not write, run workflows, or read the audit log', async () => {
    expect((await get(`/api/w/${demoWs}/products`, viewerTok)).statusCode).toBe(200);
    const create = await t.app.inject({
      method: 'POST', url: `/api/w/${demoWs}/products`, headers: t.auth(viewerTok),
      payload: { sku: 'V-1', name: 'Viewer product', sellingPriceAed: 10 },
    });
    expect(create.statusCode).toBe(403);
    const run = await t.app.inject({
      method: 'POST', url: `/api/w/${demoWs}/automation/workflows/product-rescore/run`,
      headers: { ...t.auth(viewerTok), 'idempotency-key': 'viewer-attempt-1' },
    });
    expect(run.statusCode).toBe(403);
    expect((await get(`/api/w/${demoWs}/audit`, viewerTok)).statusCode).toBe(403);
  });

  it('owner can read the audit log', async () => {
    expect((await get(`/api/w/${demoWs}/audit`, ownerTok)).statusCode).toBe(200);
  });

  it('a deactivated user loses access immediately, even with a valid token', async () => {
    await t.db.query("UPDATE users SET is_active = false WHERE email = 'viewer@nexa.demo'");
    expect((await get(`/api/w/${demoWs}/products`, viewerTok)).statusCode).toBe(404);
    await t.db.query("UPDATE users SET is_active = true WHERE email = 'viewer@nexa.demo'");
  });
});
