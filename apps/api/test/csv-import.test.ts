import { QUOTE_CSV_TEMPLATE } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';

let t: TestCtx;
let owner: string, viewer: string, other: string;
let ws: string, otherWs: string;

const HEADER = 'sku,supplier_name,unit_price,currency,fx_to_aed,moq,lead_time_days,intl_shipping_per_unit_aed,duty_rate_percent,clearance_handling_per_unit_aed,quality,quoted_at,notes';
const SUP = 'Shenzhen BrightGear Co.';

beforeAll(async () => {
  t = await createTestCtx();
  owner = await t.login('owner@nexa.demo');
  viewer = await t.login('viewer@nexa.demo');
  other = await t.login('owner@other.demo');
  ws = t.seed.workspaces.demo;
  otherWs = t.seed.workspaces.other;
});
afterAll(() => t.close());

const importCsv = (csv: string, opts: { dryRun?: boolean; token?: string; workspace?: string } = {}) =>
  t.app.inject({
    method: 'POST', url: `/api/w/${opts.workspace ?? ws}/quotes/import`, headers: t.auth(opts.token ?? owner),
    payload: { csv, dryRun: opts.dryRun ?? false },
  });
const quoteCount = async () => (await t.db.query('SELECT count(*)::int n FROM supplier_quotes WHERE workspace_id = $1', [ws])).rows[0].n as number;

describe('CSV quote import: valid files', () => {
  it('imports valid rows, applies defaults, parses quoted notes, and audits the import', async () => {
    const before = await quoteCount();
    const csv = [
      HEADER,
      `NX-LED-001,${SUP},4.05,usd,3.6725,200,18,3.5,5,0.5,verified,2026-10-01,"Quoted by email, valid 30 days"`,
      `nx-msg-003,${SUP.toLowerCase()},12,USD,3.6725,100,,,,,,2026-10-01,=SUM(A1:A2)`,
    ].join('\n');
    const res = await importCsv(csv);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ imported: 2, totalRows: 2, validRows: 2, errors: [] });
    expect(await quoteCount()).toBe(before + 2);

    const { rows } = await t.db.query(
      `SELECT q.currency, q.duty_rate, q.quality, q.notes, q.lead_time_days FROM supplier_quotes q
       JOIN products p ON p.id = q.product_id WHERE p.sku = 'NX-MSG-003' AND q.unit_price = 12`);
    expect(rows[0]).toMatchObject({ currency: 'USD', duty_rate: 0.05, quality: 'estimate', notes: '=SUM(A1:A2)', lead_time_days: null });
    const audit = await t.db.query("SELECT metadata FROM audit_events WHERE action = 'quotes.imported'");
    expect(audit.rows[0].metadata.count).toBe(2);
  });

  it('accepts the downloadable template as a dry run', async () => {
    const res = await importCsv(QUOTE_CSV_TEMPLATE.replace('Shenzhen BrightGear Co.', SUP), { dryRun: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ dryRun: true, imported: 0, validRows: 1 });
  });

  it('dry run validates but writes nothing', async () => {
    const before = await quoteCount();
    const res = await importCsv(`${HEADER}\nNX-ORG-004,Istanbul Home Supply,99,TRY,0.11,10,,,,,,2026-10-05,`, { dryRun: true });
    expect(res.json().validRows).toBe(1);
    expect(await quoteCount()).toBe(before);
  });
});

describe('CSV quote import: invalid rows', () => {
  it('reports every bad row with its row number and field, and writes nothing (all-or-nothing)', async () => {
    const before = await quoteCount();
    const csv = [
      HEADER,
      `NX-LED-001,${SUP},3.9,USD,3.6725,10,,,,,,2026-10-02,fine row`, // row 2 valid
      `NOPE-999,${SUP},5,USD,3.67,10,,,,,,2026-10-02,`,                // row 3 unknown sku
      `NX-LED-001,Ghost Supplier,5,USD,3.67,10,,,,,,2026-10-02,`,      // row 4 unknown supplier
      `NX-LED-001,${SUP},abc,USD,3.67,10,,,,,,2026-10-02,`,            // row 5 non-numeric price
      `NX-LED-001,${SUP},-4,USD,3.67,10,,,,,,2026-10-02,`,             // row 6 negative price
      `NX-LED-001,${SUP},,USD,3.67,10,,,,,,2026-10-02,`,               // row 7 blank price
      `NX-LED-001,${SUP},5,US,3.67,10,,,,,,2026-10-02,`,               // row 8 bad currency
      `NX-LED-001,${SUP},5,USD,0,10,,,,,,2026-10-02,`,                 // row 9 zero fx
      `NX-LED-001,${SUP},5,USD,3.67,1.5,,,,,,2026-10-02,`,             // row 10 fractional moq
      `NX-LED-001,${SUP},5,USD,3.67,10,,,150,,,2026-10-02,`,           // row 11 duty > 100
      `NX-LED-001,${SUP},5,USD,3.67,10,,,,,great,2026-10-02,`,         // row 12 bad quality
      `NX-LED-001,${SUP},5,USD,3.67,10,,,,,,2026-02-31,`,              // row 13 impossible date
      `NX-LED-001,${SUP},5,USD,3.67,10,999,,,,,2026-10-02,`,           // row 14 lead time > 365
      `,${SUP},5,USD,3.67,10,,,,,,2026-10-02,`,                        // row 15 missing sku
    ].join('\n');
    const res = await importCsv(csv);
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.imported).toBe(0);
    expect(body.totalRows).toBe(14);
    expect(body.validRows).toBe(1);

    const byRow = (n: number) => body.errors.filter((e: { row: number }) => e.row === n);
    expect(byRow(2)).toHaveLength(0);
    expect(byRow(3)[0]).toMatchObject({ field: 'sku' });
    expect(byRow(4)[0]).toMatchObject({ field: 'supplier_name' });
    expect(byRow(5)[0]).toMatchObject({ field: 'unit_price' });
    expect(byRow(6)[0]).toMatchObject({ field: 'unit_price' });
    expect(byRow(7)[0]).toMatchObject({ field: 'unit_price', message: 'is required' });
    expect(byRow(8)[0]).toMatchObject({ field: 'currency' });
    expect(byRow(9)[0]).toMatchObject({ field: 'fx_to_aed' });
    expect(byRow(10)[0]).toMatchObject({ field: 'moq' });
    expect(byRow(11)[0]).toMatchObject({ field: 'duty_rate_percent' });
    expect(byRow(12)[0]).toMatchObject({ field: 'quality' });
    expect(byRow(13)[0]).toMatchObject({ field: 'quoted_at' });
    expect(byRow(14)[0]).toMatchObject({ field: 'lead_time_days' });
    expect(byRow(15)[0]).toMatchObject({ field: 'sku', message: 'is required' });
    expect(await quoteCount()).toBe(before); // the one valid row was NOT imported
  });

  it('detects duplicates inside the file and against stored quotes', async () => {
    const row = `NX-BTL-002,${SUP},3.3,USD,3.6725,25,,,,,,2026-10-09,`;
    const first = await importCsv(`${HEADER}\n${row}`);
    expect(first.statusCode).toBe(200);

    const again = await importCsv(`${HEADER}\n${row}`);
    expect(again.statusCode).toBe(422);
    expect(again.json().errors[0].message).toContain('already exists');

    const inFile = await importCsv(`${HEADER}\nNX-BTL-002,${SUP},3.4,USD,3.6725,25,,,,,,2026-10-09,\nNX-BTL-002,${SUP},3.4,USD,3.6725,25,,,,,,2026-10-09,`);
    expect(inFile.statusCode).toBe(422);
    expect(inFile.json().errors).toEqual([expect.objectContaining({ row: 3, message: expect.stringContaining('earlier row') })]);
  });

  it('rejects archived products and archived suppliers', async () => {
    const pid = (await t.db.query("SELECT id FROM products WHERE workspace_id = $1 AND sku = 'NX-CAM-005'", [ws])).rows[0].id;
    await t.app.inject({ method: 'POST', url: `/api/w/${ws}/products/${pid}/archive`, headers: t.auth(owner) });
    const sid = (await t.db.query("SELECT id FROM suppliers WHERE workspace_id = $1 AND name = 'Dubai Trade Hub LLC'", [ws])).rows[0].id;
    await t.app.inject({ method: 'POST', url: `/api/w/${ws}/suppliers/${sid}/archive`, headers: t.auth(owner) });

    const res = await importCsv(`${HEADER}\nNX-CAM-005,${SUP},5,USD,3.67,10,,,,,,2026-10-02,\nNX-LED-001,Dubai Trade Hub LLC,5,AED,1,10,,,,,,2026-10-02,`);
    expect(res.statusCode).toBe(422);
    const msgs = res.json().errors.map((e: { message: string }) => e.message).join(' | ');
    expect(msgs).toContain('product "NX-CAM-005" is archived');
    expect(msgs).toContain('supplier "Dubai Trade Hub LLC" is archived');
  });

  it('rejects structural problems in the header and file', async () => {
    const cases: [string, string][] = [
      ['sku,unit_price\nNX-LED-001,5', 'Missing required column'],
      [`${HEADER},surprise\nNX-LED-001,${SUP},5,USD,3.67,10,,,,,,2026-10-02,,x`, 'Unknown column'],
      [`sku,sku,supplier_name,unit_price\nA,B,C,1`, 'Duplicate column'],
      [`${HEADER}\n`, 'no data rows'],
      [`${HEADER}\n"NX-LED-001,${SUP},5`, 'Unterminated'],
    ];
    for (const [csv, expected] of cases) {
      const res = await importCsv(csv);
      expect(res.statusCode, expected).toBe(422);
      expect(res.json().errors[0].message).toContain(expected);
      expect(res.json().errors[0].row).toBe(1);
    }
  });

  it('flags rows with more values than the header has', async () => {
    const res = await importCsv(`sku,supplier_name,unit_price\nNX-LED-001,${SUP},5,extra,values`);
    expect(res.statusCode).toBe(422);
    expect(res.json().errors[0].message).toContain('Too many values');
  });

  it('rejects files over the row limit', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => `NX-LED-001,${SUP},${i + 1}`);
    const res = await importCsv(['sku,supplier_name,unit_price', ...rows].join('\n'));
    expect(res.statusCode).toBe(422);
    expect(res.json().errors[0].message).toContain('Too many rows');
  });

  it('returns 400 for an empty body or a missing csv field', async () => {
    expect((await importCsv('')).statusCode).toBe(400);
    const res = await t.app.inject({ method: 'POST', url: `/api/w/${ws}/quotes/import`, headers: t.auth(owner), payload: {} });
    expect(res.statusCode).toBe(400);
  });
});

describe('CSV quote import: permissions and workspace isolation', () => {
  it('forbids viewers', async () => {
    expect((await importCsv(`${HEADER}\nNX-LED-001,${SUP},5`, { token: viewer })).statusCode).toBe(403);
  });

  it('hides the workspace from other clients', async () => {
    expect((await importCsv(`${HEADER}\nNX-LED-001,${SUP},5`, { token: other })).statusCode).toBe(404);
  });

  it("cannot reference another workspace's SKUs or suppliers", async () => {
    // OTHER-001 exists only in the other workspace; importing it into the demo workspace must fail as unknown.
    const res = await importCsv(`sku,supplier_name,unit_price\nOTHER-001,${SUP},5`);
    expect(res.statusCode).toBe(422);
    expect(res.json().errors[0]).toMatchObject({ field: 'sku' });

    // And the other client importing into their own workspace cannot see demo SKUs or suppliers either.
    await t.db.query("INSERT INTO suppliers (workspace_id, name, country) VALUES ($1, 'Their Supplier', 'China')", [otherWs]);
    const theirs = await importCsv('sku,supplier_name,unit_price\nNX-LED-001,Their Supplier,5', { token: other, workspace: otherWs });
    expect(theirs.statusCode).toBe(422);
    expect(theirs.json().errors[0].message).toContain('no product with SKU');
    const theirs2 = await importCsv('sku,supplier_name,unit_price\nOTHER-001,Shenzhen BrightGear Co.,5', { token: other, workspace: otherWs });
    expect(theirs2.json().errors[0]).toMatchObject({ field: 'supplier_name' });
  });
});
