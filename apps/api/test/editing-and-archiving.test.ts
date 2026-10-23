import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string, other: string;
let ws: string, otherWs: string;
let ledId: string, supplierId: string;

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  other = await t.login('owner@other.demo');
  ws = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;
  ledId = (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku = 'NX-LED-001'", [ws])).rows[0].id;
  supplierId = (await t.db.query("SELECT id FROM suppliers WHERE workspace_id = $1 AND name LIKE 'Shenzhen%'", [ws])).rows[0].id;
});
afterAll(() => t.close());

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: unknown) =>
  t.app.inject({ method, url, headers: t.auth(token), payload: payload as object | undefined });

describe('editing products', () => {
  it('updates only the supplied fields and never resets the others', async () => {
    await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, { status: 'approved' });
    const res = await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, { name: 'Renamed Lamp' });
    expect(res.statusCode).toBe(200);
    const p = res.json();
    expect(p.name).toBe('Renamed Lamp');
    expect(p.status).toBe('approved'); // untouched by the second patch
    expect(p.sellingPriceAed).toBe(79);
    expect(p.competitionQuality).toBe('assumption');
  });

  it('can clear nullable fields with null', async () => {
    const res = await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, { category: null, competitionLevel: null });
    expect(res.json().category).toBeNull();
    expect(res.json().competitionLevel).toBeNull();
  });

  it('rejects invalid values and empty patches with 400', async () => {
    expect((await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, { sellingPriceAed: -1 })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, { status: 'bogus' })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, {})).statusCode).toBe(400);
    expect((await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, { competitionLevel: 4 })).statusCode).toBe(400);
  });

  it('refuses to rename a SKU onto another product (409)', async () => {
    const res = await call('PATCH', `/api/w/${ws}/products/${ledId}`, owner, { sku: 'NX-BTL-002' });
    expect(res.statusCode).toBe(409);
  });

  it('writes an audit event listing the changed fields', async () => {
    const { rows } = await t.db.query("SELECT metadata FROM audit_events WHERE action = 'product.updated' ORDER BY id DESC LIMIT 1");
    expect(rows[0].metadata.fields).toContain('category');
  });

  it('is forbidden for viewers and invisible to other workspaces', async () => {
    expect((await call('PATCH', `/api/w/${ws}/products/${ledId}`, viewer, { name: 'x' })).statusCode).toBe(403);
    expect((await call('PATCH', `/api/w/${ws}/products/${ledId}`, other, { name: 'x' })).statusCode).toBe(404);
    expect((await call('PATCH', `/api/w/${otherWs}/products/${ledId}`, other, { name: 'x' })).statusCode).toBe(404);
    expect((await call('POST', `/api/w/${otherWs}/products/${ledId}/archive`, other)).statusCode).toBe(404);
  });
});

describe('editing suppliers', () => {
  it('updates fields, validates input, and is isolated', async () => {
    const ok = await call('PATCH', `/api/w/${ws}/suppliers/${supplierId}`, owner, { reliabilityNote: 'Updated note' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().reliabilityNote).toBe('Updated note');
    expect(ok.json().country).toBe('China');
    expect((await call('PATCH', `/api/w/${ws}/suppliers/${supplierId}`, owner, { country: 'x' })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/w/${ws}/suppliers/${supplierId}`, owner, {})).statusCode).toBe(400);
    expect((await call('PATCH', `/api/w/${ws}/suppliers/${supplierId}`, viewer, { name: 'x' })).statusCode).toBe(403);
    expect((await call('PATCH', `/api/w/${ws}/suppliers/${supplierId}`, other, { name: 'x' })).statusCode).toBe(404);
    expect((await call('PATCH', `/api/w/${otherWs}/suppliers/${supplierId}`, other, { name: 'x' })).statusCode).toBe(404);
  });
});

describe('archiving products', () => {
  let id: string;
  it('hides an archived product from lists, overview and scoring but keeps all its data', async () => {
    id = (await call('POST', `/api/w/${ws}/products`, owner, { sku: 'ARC-1', name: 'Archive me', sellingPriceAed: 99 })).json().id;
    await call('POST', `/api/w/${ws}/products/${id}/quotes`, owner, { supplierId, unitPrice: 3, currency: 'USD', fxToAed: 3.67 });
    const before = (await t.db.query('SELECT count(*)::int n FROM supplier_quotes WHERE product_id = $1', [id])).rows[0].n;

    const res = await call('POST', `/api/w/${ws}/products/${id}/archive`, owner);
    expect(res.statusCode).toBe(200);
    expect(res.json().archivedAt).toBeTruthy();

    const active = (await call('GET', `/api/w/${ws}/products`, owner)).json().products;
    expect(active.some((p: { id: string }) => p.id === id)).toBe(false);
    const archived = (await call('GET', `/api/w/${ws}/products?archived=archived`, owner)).json().products;
    expect(archived.map((p: { id: string }) => p.id)).toEqual([id]);
    const all = (await call('GET', `/api/w/${ws}/products?archived=all`, owner)).json().products;
    expect(all.some((p: { id: string }) => p.id === id)).toBe(true);

    const ov = (await call('GET', `/api/w/${ws}/overview`, owner)).json();
    expect(ov.alerts.some((a: { productId: string }) => a.productId === id)).toBe(false);
    expect(ov.products.total).toBe(5);

    expect((await t.db.query('SELECT count(*)::int n FROM supplier_quotes WHERE product_id = $1', [id])).rows[0].n).toBe(before);
  });

  it('blocks edits, quotes, evidence and score snapshots on an archived product with 409', async () => {
    const checks = [
      call('PATCH', `/api/w/${ws}/products/${id}`, owner, { name: 'nope' }),
      call('POST', `/api/w/${ws}/products/${id}/quotes`, owner, { supplierId, unitPrice: 9, currency: 'USD', fxToAed: 3.67 }),
      call('POST', `/api/w/${ws}/products/${id}/evidence`, owner, { kind: 'social', label: 'x', strength: 0.5, quality: 'estimate' }),
      call('POST', `/api/w/${ws}/products/${id}/score`, owner, {}),
    ];
    for (const r of await Promise.all(checks)) {
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe('archived');
    }
  });

  it('still lets you read an archived product and its economics', async () => {
    expect((await call('GET', `/api/w/${ws}/products/${id}`, owner)).statusCode).toBe(200);
    expect((await call('GET', `/api/w/${ws}/products/${id}/economics`, owner)).statusCode).toBe(200);
  });

  it('skips archived products in the scoring refresh', async () => {
    const trig = await t.app.inject({
      method: 'POST', url: `/api/w/${ws}/automation/workflows/product-rescore/run`, headers: { ...t.auth(owner), 'idempotency-key': 'archived-scan-1' },
    });
    const { runId, runToken } = t.engine.calls.at(-1)!.payload;
    expect(trig.statusCode).toBe(202);
    const done = await t.app.inject({ method: 'POST', url: `/api/service/runs/${runId}/product-rescore`, headers: { 'x-run-token': runToken } });
    expect(done.json().run.status).toBe('succeeded');
    const scoredForArchived = (await t.db.query('SELECT count(*)::int n FROM product_scores WHERE product_id = $1', [id])).rows[0].n;
    expect(scoredForArchived).toBe(0);
  });

  it('restores the product, after which everything works again; archiving twice is harmless', async () => {
    const first = (await call('POST', `/api/w/${ws}/products/${id}/archive`, owner)).json().archivedAt;
    const second = (await call('POST', `/api/w/${ws}/products/${id}/archive`, owner)).json().archivedAt;
    expect(second).toBe(first);
    const restored = await call('POST', `/api/w/${ws}/products/${id}/restore`, owner);
    expect(restored.json().archivedAt).toBeNull();
    expect((await call('PATCH', `/api/w/${ws}/products/${id}`, owner, { name: 'Restored' })).statusCode).toBe(200);
    expect((await call('POST', `/api/w/${ws}/products/${id}/score`, owner, {})).statusCode).toBe(200);
  });

  it('only operators and above can archive', async () => {
    expect((await call('POST', `/api/w/${ws}/products/${id}/archive`, viewer)).statusCode).toBe(403);
  });
});

describe('archiving suppliers', () => {
  let sid: string;
  it('blocks new quotes and edits for an archived supplier but keeps existing quotes', async () => {
    sid = (await call('POST', `/api/w/${ws}/suppliers`, owner, { name: 'Temp Supplier', country: 'Oman' })).json().id;
    await call('POST', `/api/w/${ws}/products/${ledId}/quotes`, owner, { supplierId: sid, unitPrice: 2, currency: 'USD', fxToAed: 3.67 });
    expect((await call('POST', `/api/w/${ws}/suppliers/${sid}/archive`, owner)).json().archivedAt).toBeTruthy();

    const quote = await call('POST', `/api/w/${ws}/products/${ledId}/quotes`, owner, { supplierId: sid, unitPrice: 5, currency: 'USD', fxToAed: 3.67 });
    expect(quote.statusCode).toBe(409);
    expect(quote.json().error).toBe('archived');
    expect((await call('PATCH', `/api/w/${ws}/suppliers/${sid}`, owner, { name: 'x' })).statusCode).toBe(409);

    const list = (await call('GET', `/api/w/${ws}/suppliers`, owner)).json().suppliers;
    expect(list.some((s: { id: string }) => s.id === sid)).toBe(false);
    const archived = (await call('GET', `/api/w/${ws}/suppliers?archived=archived`, owner)).json().suppliers;
    expect(archived[0].quoteCount).toBe(1);
  });

  it('restores', async () => {
    expect((await call('POST', `/api/w/${ws}/suppliers/${sid}/restore`, owner)).json().archivedAt).toBeNull();
    const q = await call('POST', `/api/w/${ws}/products/${ledId}/quotes`, owner, { supplierId: sid, unitPrice: 5, currency: 'USD', fxToAed: 3.67 });
    expect(q.statusCode).toBe(201);
  });
});

describe('duplicate quotes', () => {
  const quote = { unitPrice: 7.5, currency: 'USD', fxToAed: 3.6725, moq: 50, quotedAt: '2026-10-01' };
  it('rejects an identical quote with 409 and allows a different price', async () => {
    const url = `/api/w/${ws}/products/${ledId}/quotes`;
    expect((await call('POST', url, owner, { supplierId, ...quote })).statusCode).toBe(201);
    const dup = await call('POST', url, owner, { supplierId, ...quote });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().message).toContain('already has a quote');
    expect((await call('POST', url, owner, { supplierId, ...quote, unitPrice: 7.6 })).statusCode).toBe(201);
    expect((await call('POST', url, owner, { supplierId, ...quote, quotedAt: '2026-10-02' })).statusCode).toBe(201);
  });

  it('is enforced by the database as well', async () => {
    await expect(t.db.query(
      `INSERT INTO supplier_quotes (workspace_id, product_id, supplier_id, unit_price, currency, fx_to_aed, moq, quoted_at)
       VALUES ($1,$2,$3,7.5,'USD',3.6725,50,'2026-10-01')`, [ws, ledId, supplierId])).rejects.toThrow(/duplicate key/i);
  });
});
