import { hashPassword } from '../auth/password.js';
import type { Db } from './pool.js';

export interface SeedResult {
  created: boolean;
  workspaces: { demo: string; other: string };
  users: Record<'owner' | 'viewer' | 'otherOwner', { id: string; email: string }>;
}

const SAMPLE_SOURCE = 'Sample dataset (not real market data)';

interface SeedProduct {
  sku: string; name: string; category: string; price: number; competition: number;
  quotes: { supplier: number; unit: number; cur: string; fx: number; ship: number; duty: number; lead: number; q: 'verified' | 'estimate' }[];
  evidence: { kind: string; label: string; strength: number; q: 'verified' | 'estimate' | 'assumption' }[];
}

const SUPPLIERS = [
  { name: 'Shenzhen BrightGear Co.', country: 'China', reliabilityNote: 'Sample: 3 prior shipments, 1 delayed by 6 days' },
  { name: 'Dubai Trade Hub LLC', country: 'UAE', reliabilityNote: 'Sample: local stock, same-week dispatch' },
  { name: 'Istanbul Home Supply', country: 'Turkey', reliabilityNote: 'Sample: new supplier, no history' },
];

const PRODUCTS: SeedProduct[] = [
  {
    sku: 'NX-LED-001', name: 'Rechargeable LED Desk Lamp', category: 'Home office', price: 79, competition: 0.55,
    quotes: [{ supplier: 0, unit: 4.2, cur: 'USD', fx: 3.6725, ship: 3.5, duty: 0.05, lead: 18, q: 'verified' }],
    evidence: [
      { kind: 'search_volume', label: 'Monthly UAE searches for "desk lamp"', strength: 0.7, q: 'estimate' },
      { kind: 'competitor_listing', label: '12 marketplace listings, mid-range reviews', strength: 0.6, q: 'verified' },
    ],
  },
  {
    sku: 'NX-BTL-002', name: 'Insulated Steel Water Bottle 750ml', category: 'Lifestyle', price: 69, competition: 0.7,
    quotes: [
      { supplier: 0, unit: 2.9, cur: 'USD', fx: 3.6725, ship: 2.8, duty: 0.05, lead: 21, q: 'estimate' },
      { supplier: 1, unit: 14, cur: 'AED', fx: 1, ship: 0, duty: 0, lead: 4, q: 'verified' },
    ],
    evidence: [
      { kind: 'marketplace_sales', label: 'Top listings show high review counts', strength: 0.8, q: 'estimate' },
      { kind: 'competitor_listing', label: 'Many sellers, price pressure', strength: 0.3, q: 'verified' },
    ],
  },
  {
    sku: 'NX-MSG-003', name: 'Neck and Shoulder Massager', category: 'Wellness', price: 189, competition: 0.4,
    quotes: [{ supplier: 0, unit: 11.5, cur: 'USD', fx: 3.6725, ship: 6, duty: 0.05, lead: 25, q: 'verified' }],
    evidence: [
      { kind: 'search_volume', label: 'Seasonal demand around Ramadan and gifting', strength: 0.75, q: 'estimate' },
      { kind: 'social', label: 'Short-video interest in the category', strength: 0.7, q: 'estimate' },
      { kind: 'competitor_listing', label: '6 comparable listings', strength: 0.65, q: 'verified' },
      { kind: 'marketplace_sales', label: 'Reviews suggest steady sales', strength: 0.6, q: 'estimate' },
    ],
  },
  {
    sku: 'NX-ORG-004', name: 'Foldable Closet Organiser Set', category: 'Home', price: 59, competition: 0.5,
    quotes: [{ supplier: 2, unit: 38, cur: 'TRY', fx: 0.11, ship: 5, duty: 0.05, lead: 30, q: 'estimate' }],
    evidence: [{ kind: 'social', label: 'Home-organising content is popular', strength: 0.5, q: 'assumption' }],
  },
  {
    sku: 'NX-CAM-005', name: 'Mini Dash Camera', category: 'Auto', price: 149, competition: 0.6,
    quotes: [],
    evidence: [],
  },
];

export async function seedDemo(db: Db, password: string): Promise<SeedResult> {
  const existing = await db.query<{ id: string }>("SELECT id FROM workspaces WHERE slug = 'nexa-demo-store'");
  const hash = await hashPassword(password);

  const upsertUser = async (email: string, name: string) => {
    const r = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3)
       ON CONFLICT ((lower(email))) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`, [email, hash, name]);
    return { id: r.rows[0]!.id, email };
  };
  const owner = await upsertUser('owner@nexa.demo', 'Demo Owner');
  const viewer = await upsertUser('viewer@nexa.demo', 'Demo Viewer');
  const otherOwner = await upsertUser('owner@other.demo', 'Other Client Owner');

  const ensureWs = async (name: string, slug: string) => {
    const r = await db.query<{ id: string }>(
      `INSERT INTO workspaces (name, slug) VALUES ($1,$2) ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [name, slug]);
    return r.rows[0]!.id;
  };
  const demo = await ensureWs('Nexa Demo Store', 'nexa-demo-store');
  const other = await ensureWs('Other Client Co', 'other-client-co');

  const member = (ws: string, user: string, role: string) =>
    db.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [ws, user, role]);
  await member(demo, owner.id, 'owner');
  await member(demo, viewer.id, 'viewer');
  await member(other, otherOwner.id, 'owner');

  // Every integration is mock/disabled until credentials and permissions exist (see docs/INTEGRATIONS.md).
  const integrations: [string, string, string, string][] = [
    ['n8n', 'live', 'configured', 'Local self-hosted n8n Community Edition (internal use only)'],
    ['whatsapp', 'mock', 'demo', 'Simulated conversations. Needs WhatsApp Business Platform access.'],
    ['meta_ads', 'mock', 'demo', 'Simulated metrics. Needs Meta app, ad account and approved permissions.'],
    ['store', 'mock', 'demo', 'Sample orders. Needs Shopify or WooCommerce credentials.'],
    ['shipping', 'mock', 'demo', 'Simulated tracking. Needs a courier API account.'],
    ['payment', 'mock', 'demo', 'Simulated refunds. Needs a payment provider account.'],
    ['ai_provider', 'mock', 'demo', 'Deterministic mock. No paid AI API configured.'],
  ];
  for (const ws of [demo, other]) {
    for (const [provider, mode, status, note] of integrations) {
      await db.query(
        `INSERT INTO integration_status (workspace_id, provider, mode, status, details) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT DO NOTHING`, [ws, provider, mode, status, JSON.stringify({ note })]);
    }
  }

  if (existing.rows[0]) {
    return { created: false, workspaces: { demo, other }, users: { owner, viewer, otherOwner } };
  }

  const supplierIds: string[] = [];
  for (const s of SUPPLIERS) {
    const r = await db.query<{ id: string }>(
      `INSERT INTO suppliers (workspace_id, name, country, reliability_note, notes) VALUES ($1,$2,$3,$4,'Sample supplier record') RETURNING id`,
      [demo, s.name, s.country, s.reliabilityNote]);
    supplierIds.push(r.rows[0]!.id);
  }

  for (const p of PRODUCTS) {
    const r = await db.query<{ id: string }>(
      `INSERT INTO products (workspace_id, sku, name, category, selling_price_aed, status, competition_level, competition_quality, description)
       VALUES ($1,$2,$3,$4,$5,'researching',$6,'assumption','Sample product for the demo workspace') RETURNING id`,
      [demo, p.sku, p.name, p.category, p.price, p.competition]);
    const pid = r.rows[0]!.id;
    for (const q of p.quotes) {
      await db.query(
        `INSERT INTO supplier_quotes (workspace_id, product_id, supplier_id, unit_price, currency, fx_to_aed, moq, lead_time_days,
           intl_shipping_per_unit_aed, duty_rate, clearance_handling_per_unit_aed, quality, notes)
         VALUES ($1,$2,$3,$4,$5,$6,100,$7,$8,$9,0.5,$10,'Sample quote')`,
        [demo, pid, supplierIds[q.supplier], q.unit, q.cur, q.fx, q.lead, q.ship, q.duty, q.q]);
    }
    for (const e of p.evidence) {
      await db.query(
        `INSERT INTO product_evidence (workspace_id, product_id, kind, label, strength, quality, source) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [demo, pid, e.kind, e.label, e.strength, e.q, SAMPLE_SOURCE]);
    }
  }

  // A product in the other workspace, so isolation is visible in the demo and in tests.
  await db.query(
    `INSERT INTO products (workspace_id, sku, name, selling_price_aed, status) VALUES ($1,'OTHER-001','Other Client Secret Product',99,'idea')`, [other]);

  return { created: true, workspaces: { demo, other }, users: { owner, viewer, otherOwner } };
}
