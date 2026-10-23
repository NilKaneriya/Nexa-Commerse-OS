import { analyzeClaims } from '@nexa/shared';
import { audit } from '../services/audit.js';
import { planDayRows } from '../services/marketingMetrics.js';
import { dubaiDate } from '../services/workflows.js';
import type { Db } from './pool.js';
import type { SeedResult } from './seed.js';

const addDays = (date: string, n: number): string => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

interface SeedCampaign {
  key: string; name: string; sku: string; objective: string; status: 'draft' | 'pending_approval' | 'active' | 'completed'; daily: number; cap: number;
  startOffset: number; endOffset: number; audience: 'home' | 'gift'; metricDays: number;
  creatives: { name: string; headline: string; text: (price: string) => string; cta: string }[];
}

const CAMPAIGNS: SeedCampaign[] = [
  {
    key: 'lamp', name: 'Desk Lamp - Spring Test (demo)', sku: 'NX-LED-001', objective: 'sales', status: 'active', daily: 100, cap: 1100, startOffset: -9, endOffset: 4, audience: 'home', metricDays: 10,
    creatives: [
      { name: 'Price and product', headline: 'Rechargeable LED Desk Lamp', text: (p) => `Rechargeable LED Desk Lamp for ${p} (VAT included).`, cta: 'SHOP_NOW' },
      { name: 'Home office', headline: 'Home office: LED Desk Lamp', text: (p) => `Looking for something in home office? Meet the Rechargeable LED Desk Lamp, ${p} including VAT.`, cta: 'SHOP_NOW' },
    ],
  },
  {
    key: 'massager', name: 'Massager Gifting (demo)', sku: 'NX-MSG-003', objective: 'sales', status: 'pending_approval', daily: 150, cap: 2100, startOffset: 1, endOffset: 14, audience: 'gift', metricDays: 0,
    creatives: [{ name: 'Gift idea', headline: 'Neck and Shoulder Massager', text: (p) => `Neck and Shoulder Massager for ${p} (VAT included).`, cta: 'SHOP_NOW' }],
  },
  {
    key: 'bottle', name: 'Water Bottle - Awareness (demo)', sku: 'NX-BTL-002', objective: 'awareness', status: 'draft', daily: 60, cap: 840, startOffset: 2, endOffset: 15, audience: 'home', metricDays: 0,
    creatives: [{ name: 'Meet the bottle', headline: 'Meet the Steel Water Bottle', text: (p) => `Meet the Insulated Steel Water Bottle 750ml, ${p} including VAT.`, cta: 'LEARN_MORE' }],
  },
  {
    key: 'organiser', name: 'Closet Organiser - Retargeting (demo)', sku: 'NX-ORG-004', objective: 'sales', status: 'completed', daily: 50, cap: 700, startOffset: -30, endOffset: -17, audience: 'home', metricDays: 14,
    creatives: [{ name: 'Organise', headline: 'Foldable Closet Organiser', text: (p) => `Foldable Closet Organiser Set for ${p} (VAT included).`, cta: 'SHOP_NOW' }],
  },
];

/**
 * Demo marketing data. Every campaign name carries "(demo)" and every metric row is marked `simulated`.
 * Nothing here was published anywhere. Idempotent.
 */
export async function seedMarketingDemo(db: Db, seed: SeedResult): Promise<{ created: boolean }> {
  const ws = seed.workspaces.demo;
  const existing = await db.query('SELECT 1 FROM campaigns WHERE workspace_id = $1 LIMIT 1', [ws]);
  if (existing.rows[0]) return { created: false };

  const owner = seed.users.owner.id;
  const actor = { type: 'user' as const, userId: owner };
  const today = dubaiDate();
  const products = new Map((await db.query<{ sku: string; id: string; price: number; name: string; category: string | null; description: string | null }>(
    'SELECT sku, id, selling_price_aed AS price, name, category, description FROM products WHERE workspace_id = $1', [ws])).rows.map((r) => [r.sku, r]));

  const audiences = {
    home: (await db.query<{ id: string }>(
      `INSERT INTO audiences (workspace_id, name, description, age_min, age_max, genders, locations, interests, rationale, source, created_by)
       VALUES ($1,'Home office shoppers (UAE)','Demo audience',25,54,'{all}','{Dubai,"Abu Dhabi",Sharjah}','{"Home office","Remote work","Home improvement"}',
               'Demo rule of thumb for home-office products. Not Meta audience data.','planner',$2) RETURNING id`, [ws, owner])).rows[0]!.id,
    gift: (await db.query<{ id: string }>(
      `INSERT INTO audiences (workspace_id, name, description, age_min, age_max, genders, locations, interests, rationale, source, created_by)
       VALUES ($1,'Gift buyers (UAE)','Demo audience',25,55,'{all}','{Dubai,"Abu Dhabi"}','{Wellness,"Self-care","Gift ideas"}',
               'Demo rule of thumb for wellness gifting. Not Meta audience data.','manual',$2) RETURNING id`, [ws, owner])).rows[0]!.id,
  };

  for (const c of CAMPAIGNS) {
    const p = products.get(c.sku);
    if (!p) continue;
    const priceText = `AED ${p.price.toFixed(2)}`;
    const start = addDays(today, c.startOffset);
    const end = addDays(today, c.endOffset);
    const created = new Date(Date.now() - Math.max(0, -c.startOffset + 1) * 86_400_000);

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO campaigns (workspace_id, name, description, objective, product_id, status, version, daily_budget_aed, total_budget_cap_aed, start_date, end_date,
         provider, external_id, planner, created_by, created_at, updated_at, activated_at, completed_at)
       VALUES ($1,$2,'Demo campaign. Simulated: nothing was published and no money was spent.',$3,$4,$5,1,$6,$7,$8,$9,'mock',$10,$11,$12,$13,$13,$14,$15) RETURNING id`,
      [ws, c.name, c.objective, p.id, c.status, c.daily, c.cap, start, end,
       c.status === 'active' || c.status === 'completed' ? `mock-campaign-seed-${c.key}` : null,
       JSON.stringify({ provider: 'mock-planner-v1', assumptions: ['Demo data'], missingInformation: ['No Meta account data'] }), owner, created,
       c.status === 'active' || c.status === 'completed' ? created : null, c.status === 'completed' ? new Date(`${end}T20:00:00Z`) : null]);
    const id = rows[0]!.id;

    const adSet = await db.query<{ id: string }>(
      'INSERT INTO ad_sets (workspace_id, campaign_id, audience_id, name, daily_budget_aed) VALUES ($1,$2,$3,$4,$5) RETURNING id', [ws, id, audiences[c.audience], 'Main ad set', c.daily]);
    for (const cr of c.creatives) {
      const text = cr.text(priceText);
      if (!analyzeClaims(`${cr.headline} ${text}`, { name: p.name, category: p.category, description: p.description, priceAed: p.price }).ok) throw new Error(`Seed creative "${cr.name}" has unsupported claims`);
      await db.query(
        `INSERT INTO creatives (workspace_id, campaign_id, ad_set_id, name, headline, primary_text, call_to_action, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ws, id, adSet.rows[0]!.id, cr.name, cr.headline.slice(0, 40), text, cr.cta, owner]);
    }

    await db.query(`INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, actor_user_id, reason, campaign_version, created_at) VALUES ($1,$2,NULL,'draft','user',$3,'Created (demo)',1,$4)`, [ws, id, owner, created]);
    if (c.status !== 'draft') {
      await db.query(`INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, actor_user_id, reason, campaign_version, created_at) VALUES ($1,$2,'draft','pending_approval','user',$3,'Submitted for approval',1,$4)`, [ws, id, owner, created]);
      const approved = c.status === 'active' || c.status === 'completed';
      await db.query(
        `INSERT INTO campaign_approvals (workspace_id, campaign_id, campaign_version, requested_by, requested_at, requested_daily_aed, requested_cap_aed, decision, decided_by, decided_at, decision_note,
           approved_daily_aed, approved_cap_aed, consumed_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [ws, id, owner, created, c.daily, c.cap, approved ? 'consumed' : 'pending', approved ? owner : null, approved ? created : null, approved ? 'Approved (demo)' : null,
         approved ? c.daily : null, approved ? c.cap : null, approved ? created : null]);
      if (approved) {
        await db.query(`INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, actor_user_id, reason, campaign_version, created_at) VALUES ($1,$2,'pending_approval','approved','user',$3,'Approved (demo)',1,$4)`, [ws, id, owner, created]);
        await db.query(`INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, actor_user_id, reason, campaign_version, created_at) VALUES ($1,$2,'approved','active','user',$3,'Activated (simulated: nothing was published and no money is spent)',1,$4)`, [ws, id, owner, created]);
        const approval = (await db.query<{ id: string }>('SELECT id FROM campaign_approvals WHERE campaign_id = $1', [id])).rows[0]!.id;
        await db.query('UPDATE campaigns SET authorized_approval_id = $2, authorized_version = 1 WHERE id = $1', [id, approval]);
      }
      if (c.status === 'completed') {
        await db.query(`INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, reason, campaign_version, created_at) VALUES ($1,$2,'active','completed','service','End date reached',1,$3)`, [ws, id, new Date(`${end}T20:00:00Z`)]);
      }
    }

    if (c.metricDays > 0) {
      const dates = Array.from({ length: c.metricDays }, (_, i) => addDays(c.status === 'active' ? today : end, -(c.metricDays - 1 - i)));
      const lastDate = dates.at(-1)!;
      const rowsPlanned = planDayRows({ campaignId: id, dates, today: lastDate, fraction: c.status === 'active' ? 0.5 : 1, dailyBudgetAed: c.daily, priceAed: p.price, capAed: c.cap, spentOutsideAed: 0 });
      for (const { date, m } of rowsPlanned) {
        await db.query(
          `INSERT INTO campaign_daily_metrics (workspace_id, campaign_id, metric_date, spend_aed, impressions, clicks, conversions, revenue_aed, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'simulated')`,
          [ws, id, date, m.spendAed, m.impressions, m.clicks, m.conversions, m.revenueAed]);
      }
    }
    await audit(db, { workspaceId: ws, actor, action: 'campaign.created', entityType: 'campaign', entityId: id, metadata: { via: 'seed', demo: true } });
  }
  return { created: true };
}
