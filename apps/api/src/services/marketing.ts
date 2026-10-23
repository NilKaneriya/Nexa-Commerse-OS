import {
  analyzeClaims, assumptionsInput, evaluateCampaignRisks, summarizeMetrics,
  type AudienceInput, type CampaignInput, type CampaignStatus, type ClaimIssue, type CreativeInput, type EconomicsView, type PlanRequest, type Role, type RiskItem,
} from '@nexa/shared';
import { z } from 'zod';
import type { adSetPatch, audiencePatch, campaignPatch, creativePatch, marketingSettingsPatch } from '@nexa/shared';
import type { CampaignPlan, CampaignPlannerProvider } from '../adapters/campaignPlanner.js';
import { MarketingProviderError, type MarketingProvider, type MarketingProviderRegistry } from '../adapters/marketingProvider.js';
import { withTx, type Db } from '../db/pool.js';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { availableStock } from './inventory.js';
import { computeEconomics } from './products.js';
import { dubaiDate } from './workflows.js';

export interface MarketingDeps { db: Db; providers: MarketingProviderRegistry; planner: CampaignPlannerProvider }
type Tx = import('pg').PoolClient;

const DEFAULT_ASSUMPTIONS = assumptionsInput.parse({});

// ---- settings and limits ------------------------------------------------------------------------------

export interface MarketingSettings { maxCampaignDailyAed: number; maxCampaignTotalAed: number; maxActiveDailyAed: number; alertThresholdPct: number }

export async function getSettings(db: Db | Tx, ws: string): Promise<MarketingSettings> {
  await db.query('INSERT INTO workspace_marketing_settings (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING', [ws]);
  const { rows } = await db.query('SELECT * FROM workspace_marketing_settings WHERE workspace_id = $1', [ws]);
  const r = rows[0];
  return { maxCampaignDailyAed: r.max_campaign_daily_aed, maxCampaignTotalAed: r.max_campaign_total_aed, maxActiveDailyAed: r.max_active_daily_aed, alertThresholdPct: r.alert_threshold_pct };
}

export async function updateSettings(db: Db, ws: string, patch: z.infer<typeof marketingSettingsPatch>, role: Role, actor: Actor) {
  await requireApprover(role, db, ws, actor, 'settings.update');
  const cols: Record<string, string> = { maxCampaignDailyAed: 'max_campaign_daily_aed', maxCampaignTotalAed: 'max_campaign_total_aed', maxActiveDailyAed: 'max_active_daily_aed', alertThresholdPct: 'alert_threshold_pct' };
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, col] of Object.entries(cols)) {
    const v = (patch as Record<string, unknown>)[k];
    if (v !== undefined) { values.push(v); sets.push(`${col} = $${values.length + 1}`); }
  }
  await getSettings(db, ws);
  await db.query(`UPDATE workspace_marketing_settings SET ${sets.join(', ')}, updated_by = $${values.length + 2}, updated_at = now() WHERE workspace_id = $1`, [ws, ...values, actor.userId ?? null]);
  await audit(db, { workspaceId: ws, actor, action: 'marketing.settings_updated', entityType: 'marketing_settings', entityId: ws, metadata: { fields: Object.keys(patch) } });
  return getSettings(db, ws);
}

/** Server-side budget limits. A refusal is recorded in the audit trail and returned as a 422. */
async function assertWithinLimits(db: Db, ws: string, daily: number, cap: number, actor: Actor, campaignId: string | null, action: string): Promise<void> {
  const s = await getSettings(db, ws);
  const breaches: string[] = [];
  if (daily > s.maxCampaignDailyAed) breaches.push(`daily budget AED ${daily.toFixed(2)} is above the limit of AED ${s.maxCampaignDailyAed.toFixed(2)} per campaign`);
  if (cap > s.maxCampaignTotalAed) breaches.push(`total cap AED ${cap.toFixed(2)} is above the limit of AED ${s.maxCampaignTotalAed.toFixed(2)} per campaign`);
  if (breaches.length === 0) return;
  await audit(db, { workspaceId: ws, actor, action: 'campaign.budget_rejected', entityType: 'campaign', entityId: campaignId ?? undefined, metadata: { attempted: action, daily, cap, limits: s } });
  throw new HttpError(422, `Budget refused: ${breaches.join('; ')}.`, 'budget_limit', { limits: s, requested: { dailyBudgetAed: daily, totalBudgetCapAed: cap } });
}

async function assertActiveBudgetRoom(db: Db | Tx, ws: string, campaignId: string, daily: number, actor: Actor, auditDb: Db): Promise<void> {
  const s = await getSettings(db, ws);
  const { rows } = await db.query<{ total: number }>(
    `SELECT COALESCE(sum(daily_budget_aed), 0) AS total FROM campaigns WHERE workspace_id = $1 AND status = 'active' AND id <> $2`, [ws, campaignId]);
  const total = rows[0]!.total + daily;
  if (total > s.maxActiveDailyAed) {
    await audit(auditDb, { workspaceId: ws, actor, action: 'campaign.budget_rejected', entityType: 'campaign', entityId: campaignId, metadata: { attempted: 'activate', activeDailyTotal: total, limit: s.maxActiveDailyAed } });
    throw new HttpError(422, `Budget refused: active campaigns would spend AED ${total.toFixed(2)} per day, above the workspace limit of AED ${s.maxActiveDailyAed.toFixed(2)}.`, 'budget_limit', { limits: s, activeDailyTotal: total });
  }
}

// ---- permissions --------------------------------------------------------------------------------

/** Approving, activating, resuming and completing spend money, so they need an admin or owner. Refusals are audited. */
async function requireApprover(role: Role, db: Db, ws: string, actor: Actor, action: string, campaignId?: string): Promise<void> {
  if (role === 'admin' || role === 'owner') return;
  await audit(db, { workspaceId: ws, actor, action: 'campaign.unauthorized_attempt', entityType: campaignId ? 'campaign' : 'marketing_settings', entityId: campaignId ?? ws, metadata: { attempted: action, role } });
  throw forbidden('Only an admin or owner can do that');
}

// ---- rows and DTOs ---------------------------------------------------------------------------------

interface CampaignRow {
  id: string; name: string; description: string | null; objective: string; product_id: string; status: CampaignStatus; version: number;
  daily_budget_aed: number; total_budget_cap_aed: number; start_date: string; end_date: string; provider: string; external_id: string | null;
  planner: { provider?: string; assumptions?: string[]; missingInformation?: string[] } | null; authorized_approval_id: string | null; authorized_version: number | null;
  created_by: string | null; created_at: string; updated_at: string; activated_at: string | null; completed_at: string | null;
  product_name?: string; product_sku?: string; creator_name?: string | null;
}

const mapCampaign = (r: CampaignRow) => ({
  id: r.id, name: r.name, description: r.description, objective: r.objective, productId: r.product_id, productName: r.product_name ?? null, productSku: r.product_sku ?? null,
  status: r.status, version: r.version, dailyBudgetAed: r.daily_budget_aed, totalBudgetCapAed: r.total_budget_cap_aed, startDate: r.start_date, endDate: r.end_date,
  provider: r.provider, externalId: r.external_id, demoMode: r.provider === 'mock', planner: r.planner, createdBy: r.created_by, createdByName: r.creator_name ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at, activatedAt: r.activated_at, completedAt: r.completed_at,
});

const CAMPAIGN_SELECT = `SELECT c.*, p.name AS product_name, p.sku AS product_sku, u.display_name AS creator_name FROM campaigns c
  JOIN products p ON p.workspace_id = c.workspace_id AND p.id = c.product_id LEFT JOIN users u ON u.id = c.created_by`;

async function loadCampaign(db: Db | Tx, ws: string, id: string): Promise<CampaignRow> {
  const { rows } = await db.query<CampaignRow>(`${CAMPAIGN_SELECT} WHERE c.workspace_id = $1 AND c.id = $2`, [ws, id]);
  if (!rows[0]) throw notFound('Campaign');
  return rows[0];
}

async function lockCampaign(client: Tx, ws: string, id: string): Promise<CampaignRow> {
  const { rows } = await client.query<CampaignRow>('SELECT * FROM campaigns WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, id]);
  if (!rows[0]) throw notFound('Campaign');
  return rows[0];
}

interface ProductRow { id: string; sku: string; name: string; category: string | null; description: string | null; selling_price_aed: number; status: string; archived_at: string | null }

async function loadProduct(db: Db | Tx, ws: string, id: string): Promise<ProductRow> {
  const { rows } = await db.query<ProductRow>('SELECT id, sku, name, category, description, selling_price_aed, status, archived_at FROM products WHERE workspace_id = $1 AND id = $2', [ws, id]);
  if (!rows[0]) throw notFound('Product');
  return rows[0];
}

function assertSellable(p: ProductRow): void {
  if (p.archived_at) throw new HttpError(409, `"${p.name}" is archived and cannot be advertised`, 'product_unavailable');
  if (p.status === 'rejected') throw new HttpError(409, `"${p.name}" is marked rejected and cannot be advertised`, 'product_unavailable');
}

async function recordStatus(client: Tx | Db, ws: string, id: string, from: string | null, to: string, actor: Actor, reason: string | null, version: number): Promise<void> {
  await client.query(
    `INSERT INTO campaign_status_events (workspace_id, campaign_id, from_status, to_status, actor_type, actor_user_id, reason, campaign_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [ws, id, from, to, actor.type, actor.userId ?? null, reason, version]);
}

/** Money and the economics behind it come from the existing product records. Nothing is copied or hardcoded here. */
export async function campaignEconomics(db: Db | Tx, ws: string, productId: string) {
  try {
    const e = await computeEconomics(db as Db, ws, productId, DEFAULT_ASSUMPTIONS);
    const view: EconomicsView = {
      breakEvenCpaAed: e.costs.breakEvenCpaAed, estimatedCpaAed: e.costs.estimatedCpaAed, grossMarginPct: e.costs.grossMarginPct,
      expectedProfitAed: e.costs.expectedProfitAed, confidence: e.score.confidence,
    };
    return view;
  } catch (err) {
    if (err instanceof HttpError && err.code === 'no_quote') return null;
    throw err;
  }
}


const claimProduct = (p: ProductRow) => ({ name: p.name, category: p.category, description: p.description, priceAed: p.selling_price_aed });

interface CreativeRow { id: string; ad_set_id: string | null; name: string; headline: string; primary_text: string; call_to_action: string; brief: string | null; status: string; created_at: string; updated_at: string }
const mapCreative = (r: CreativeRow, p: ProductRow) => {
  const analysis = analyzeClaims(`${r.headline} ${r.primary_text}`, claimProduct(p));
  return {
    id: r.id, adSetId: r.ad_set_id, name: r.name, headline: r.headline, primaryText: r.primary_text, callToAction: r.call_to_action, brief: r.brief, status: r.status,
    createdAt: r.created_at, updatedAt: r.updated_at, claimIssues: analysis.issues, claimsOk: analysis.ok,
  };
};

interface AudienceRow { id: string; name: string; description: string | null; age_min: number; age_max: number; genders: string[]; locations: string[]; interests: string[]; rationale: string | null; source: string; created_at: string; archived_at: string | null }
const mapAudience = (r: AudienceRow) => ({
  id: r.id, name: r.name, description: r.description, ageMin: r.age_min, ageMax: r.age_max, genders: r.genders, locations: r.locations, interests: r.interests,
  rationale: r.rationale, source: r.source, createdAt: r.created_at, archivedAt: r.archived_at,
});

// ---- change control: versions and approval invalidation -------------------------------------------------------

/**
 * Called for any change that matters to what a campaign would run or spend. It bumps the version, withdraws any open
 * approval, and sends a pending/approved/paused campaign back to draft so it must be approved again. An ACTIVE campaign
 * cannot be changed: pause it first. All of this happens inside the caller's transaction.
 */
async function applyMaterialChange(client: Tx, ws: string, c: CampaignRow, actor: Actor, reason: string): Promise<{ version: number; status: CampaignStatus }> {
  if (c.status === 'active') throw new HttpError(409, 'This campaign is active. Pause it before changing budgets, audience or creatives.', 'campaign_active');
  if (c.status === 'completed') throw new HttpError(409, 'A completed campaign cannot be changed.', 'campaign_completed');
  const toDraft = c.status === 'pending_approval' || c.status === 'approved' || c.status === 'paused';
  const newStatus: CampaignStatus = toDraft ? 'draft' : c.status;
  const { rows } = await client.query<{ version: number }>(
    `UPDATE campaigns SET version = version + 1, status = $3, updated_at = now(),
       authorized_approval_id = CASE WHEN $3 = 'draft' THEN NULL ELSE authorized_approval_id END,
       authorized_version = CASE WHEN $3 = 'draft' THEN NULL ELSE authorized_version END
     WHERE workspace_id = $1 AND id = $2 RETURNING version`, [ws, c.id, newStatus]);
  const version = rows[0]!.version;
  const inv = await client.query<{ id: string; decision: string }>(
    `UPDATE campaign_approvals SET decision = 'invalidated', invalidated_reason = $3 WHERE workspace_id = $1 AND campaign_id = $2 AND decision IN ('pending','approved') RETURNING id`,
    [ws, c.id, reason]);
  if (inv.rowCount) {
    await audit(client, { workspaceId: ws, actor, action: 'campaign.approval_invalidated', entityType: 'campaign', entityId: c.id, metadata: { reason, approvals: inv.rowCount, newVersion: version } });
  }
  if (newStatus !== c.status) await recordStatus(client, ws, c.id, c.status, newStatus, actor, `Approval withdrawn: ${reason}`, version);
  return { version, status: newStatus };
}

const todayDubai = () => dubaiDate();

function assertDates(start: string, end: string): void {
  if (start < todayDubai()) throw new HttpError(422, 'The start date has already passed. Choose today or a later date.', 'dates_in_past', { today: todayDubai() });
  if (end < start) throw badRequest('The end date cannot be before the start date');
}

// ---- audiences ------------------------------------------------------------------------------------------------

export async function listAudiences(db: Db, ws: string, includeArchived = false) {
  const { rows } = await db.query<AudienceRow & { campaign_count: number }>(
    `SELECT a.*, (SELECT count(DISTINCT s.campaign_id)::int FROM ad_sets s WHERE s.workspace_id = a.workspace_id AND s.audience_id = a.id) AS campaign_count
     FROM audiences a WHERE a.workspace_id = $1 ${includeArchived ? '' : 'AND a.archived_at IS NULL'} ORDER BY a.created_at DESC`, [ws]);
  return rows.map((r) => ({ ...mapAudience(r), campaignCount: r.campaign_count }));
}

async function insertAudience(client: Db | Tx, ws: string, a: AudienceInput, actor: Actor, source: 'manual' | 'planner'): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO audiences (workspace_id, name, description, age_min, age_max, genders, locations, interests, rationale, source, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [ws, a.name, a.description ?? null, a.ageMin, a.ageMax, a.genders, a.locations, a.interests, a.rationale ?? null, source, actor.userId ?? null]);
  return rows[0]!.id;
}

export async function createAudience(db: Db, ws: string, input: AudienceInput, actor: Actor, source: 'manual' | 'planner' = 'manual') {
  const id = await insertAudience(db, ws, input, actor, source);
  await audit(db, { workspaceId: ws, actor, action: 'audience.created', entityType: 'audience', entityId: id });
  return (await listAudiences(db, ws, true)).find((a) => a.id === id)!;
}

export async function updateAudience(db: Db, ws: string, id: string, patch: z.infer<typeof audiencePatch>, actor: Actor) {
  const cur = (await db.query<AudienceRow>('SELECT * FROM audiences WHERE workspace_id = $1 AND id = $2', [ws, id])).rows[0];
  if (!cur) throw notFound('Audience');
  if (cur.archived_at) throw new HttpError(409, 'The audience is archived. Restore it first.', 'archived');
  const ageMin = patch.ageMin ?? cur.age_min;
  const ageMax = patch.ageMax ?? cur.age_max;
  if (ageMin > ageMax) throw badRequest('Minimum age cannot be above maximum age');

  const targeting = ['ageMin', 'ageMax', 'genders', 'locations', 'interests'].some((k) => (patch as Record<string, unknown>)[k] !== undefined);
  await withTx(db, async (client) => {
    if (targeting) {
      // Changing who an audience targets changes every campaign that uses it.
      const used = await client.query<{ campaign_id: string }>(`SELECT DISTINCT campaign_id FROM ad_sets WHERE workspace_id = $1 AND audience_id = $2`, [ws, id]);
      for (const { campaign_id } of used.rows) {
        const c = await lockCampaign(client, ws, campaign_id);
        if (c.status === 'completed') continue;
        await applyMaterialChange(client, ws, c, actor, `Audience "${cur.name}" was changed`);
      }
    }
    const cols: Record<string, string> = { name: 'name', description: 'description', ageMin: 'age_min', ageMax: 'age_max', genders: 'genders', locations: 'locations', interests: 'interests', rationale: 'rationale' };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [k, col] of Object.entries(cols)) {
      const v = (patch as Record<string, unknown>)[k];
      if (v !== undefined) { values.push(v); sets.push(`${col} = $${values.length + 2}`); }
    }
    await client.query(`UPDATE audiences SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2`, [ws, id, ...values]);
  });
  await audit(db, { workspaceId: ws, actor, action: 'audience.updated', entityType: 'audience', entityId: id, metadata: { fields: Object.keys(patch) } });
  return (await listAudiences(db, ws, true)).find((a) => a.id === id)!;
}

export async function setAudienceArchived(db: Db, ws: string, id: string, archived: boolean, actor: Actor) {
  const cur = (await db.query('SELECT id FROM audiences WHERE workspace_id = $1 AND id = $2', [ws, id])).rows[0];
  if (!cur) throw notFound('Audience');
  if (archived) {
    const inUse = await db.query(
      `SELECT 1 FROM ad_sets s JOIN campaigns c ON c.workspace_id = s.workspace_id AND c.id = s.campaign_id
       WHERE s.workspace_id = $1 AND s.audience_id = $2 AND c.status IN ('active','paused','approved','pending_approval') LIMIT 1`, [ws, id]);
    if (inUse.rows[0]) throw new HttpError(409, 'This audience is used by a live or pending campaign. Change the campaign first.', 'audience_in_use');
  }
  await db.query(`UPDATE audiences SET archived_at = ${archived ? 'COALESCE(archived_at, now())' : 'NULL'} WHERE workspace_id = $1 AND id = $2`, [ws, id]);
  await audit(db, { workspaceId: ws, actor, action: archived ? 'audience.archived' : 'audience.restored', entityType: 'audience', entityId: id });
  return (await listAudiences(db, ws, true)).find((a) => a.id === id)!;
}

// ---- planning ---------------------------------------------------------------------------------------------------------

export async function planCampaign(deps: MarketingDeps, ws: string, req: PlanRequest) {
  const { db } = deps;
  const product = await loadProduct(db, ws, req.productId);
  assertSellable(product);
  const [economics, stock, settings] = await Promise.all([campaignEconomics(db, ws, product.id), availableStock(db, ws, product.id), getSettings(db, ws)]);

  const plan: CampaignPlan = await deps.planner.plan({
    objective: req.objective,
    product: { id: product.id, sku: product.sku, name: product.name, category: product.category, description: product.description, priceAed: product.selling_price_aed, status: product.status },
    economics, assumptions: { adCostPerClickAed: DEFAULT_ASSUMPTIONS.adCostPerClickAed, conversionRate: DEFAULT_ASSUMPTIONS.conversionRate },
    request: { dailyBudgetAed: req.dailyBudgetAed, durationDays: req.durationDays }, availableStock: stock,
  });

  // Never propose a budget the workspace's own limits would refuse.
  const notes: RiskItem[] = [];
  let { dailyAed, totalCapAed } = plan.budget;
  if (dailyAed > settings.maxCampaignDailyAed) { dailyAed = settings.maxCampaignDailyAed; notes.push({ severity: 'info', code: 'budget_clamped', message: `The daily budget was reduced to your workspace limit of AED ${settings.maxCampaignDailyAed.toFixed(2)}.` }); }
  totalCapAed = Math.min(Math.round(dailyAed * plan.budget.durationDays * 100) / 100, settings.maxCampaignTotalAed);
  if (dailyAed > totalCapAed) dailyAed = totalCapAed;

  const start = new Date(`${todayDubai()}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() + 1);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + plan.budget.durationDays - 1);
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  return {
    plan: { ...plan, risks: [...plan.risks, ...notes], budget: { ...plan.budget, dailyAed, totalCapAed } },
    product: { id: product.id, sku: product.sku, name: product.name, category: product.category, priceAed: product.selling_price_aed, status: product.status },
    economics,
    proposal: { name: plan.suggestedName, objective: req.objective, productId: product.id, dailyBudgetAed: dailyAed, totalBudgetCapAed: totalCapAed, startDate: iso(start), endDate: iso(end) },
  };
}

// ---- campaigns: create, read, list ---------------------------------------------------------------------------------------

export async function createCampaign(db: Db, ws: string, input: CampaignInput, actor: Actor) {
  const product = await loadProduct(db, ws, input.productId);
  assertSellable(product);
  assertDates(input.startDate, input.endDate);
  await assertWithinLimits(db, ws, input.dailyBudgetAed, input.totalBudgetCapAed, actor, null, 'create');
  if (input.audienceId) {
    const a = (await db.query<{ archived_at: string | null }>('SELECT archived_at FROM audiences WHERE workspace_id = $1 AND id = $2', [ws, input.audienceId])).rows[0];
    if (!a) throw notFound('Audience');
    if (a.archived_at) throw new HttpError(409, 'The audience is archived', 'archived');
  }

  const id = await withTx(db, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO campaigns (workspace_id, name, description, objective, product_id, daily_budget_aed, total_budget_cap_aed, start_date, end_date, planner, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [ws, input.name, input.description ?? null, input.objective, input.productId, input.dailyBudgetAed, input.totalBudgetCapAed, input.startDate, input.endDate,
       input.planner ? JSON.stringify(input.planner) : null, actor.userId ?? null]);
    const cid = rows[0]!.id;
    const audienceId = input.audience ? await insertAudience(client, ws, input.audience, actor, input.planner ? 'planner' : 'manual') : input.audienceId ?? null;
    const adSet = await client.query<{ id: string }>(
      'INSERT INTO ad_sets (workspace_id, campaign_id, audience_id, name, daily_budget_aed) VALUES ($1,$2,$3,$4,$5) RETURNING id', [ws, cid, audienceId, 'Main ad set', input.dailyBudgetAed]);
    for (const c of input.creatives) {
      await client.query(
        `INSERT INTO creatives (workspace_id, campaign_id, ad_set_id, name, headline, primary_text, call_to_action, brief, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [ws, cid, adSet.rows[0]!.id, c.name, c.headline, c.primaryText, c.callToAction, c.brief ?? null, actor.userId ?? null]);
    }
    await recordStatus(client, ws, cid, null, 'draft', actor, input.planner ? `Created from the ${input.planner.provider} plan` : 'Created', 1);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.created', entityType: 'campaign', entityId: cid, metadata: { productId: input.productId, daily: input.dailyBudgetAed, cap: input.totalBudgetCapAed, planned: Boolean(input.planner) } });
    return cid;
  });
  return getCampaignDetail(db, ws, id);
}

export interface CampaignFilters { status?: string; objective?: string; productId?: string; q?: string }

export async function listCampaigns(db: Db, ws: string, f: CampaignFilters) {
  const where = ['c.workspace_id = $1'];
  const params: unknown[] = [ws];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.status) add('c.status = ?', f.status);
  if (f.objective) add('c.objective = ?', f.objective);
  if (f.productId) add('c.product_id = ?', f.productId);
  if (f.q) { params.push(`%${f.q.replace(/[%_\\]/g, '\\$&')}%`); where.push(`(c.name ILIKE $${params.length} OR p.name ILIKE $${params.length})`); }
  const { rows } = await db.query<CampaignRow & { spent: number; last_metric: string | null }>(
    `${CAMPAIGN_SELECT.replace('SELECT c.*,', `SELECT c.*, COALESCE((SELECT sum(m.spend_aed) FROM campaign_daily_metrics m WHERE m.workspace_id = c.workspace_id AND m.campaign_id = c.id AND m.source = 'simulated'), 0) AS spent,`)}
     WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC LIMIT 200`, params);
  return rows.map((r) => ({ ...mapCampaign(r), simulatedSpendAed: Number(r.spent), capUsedPct: r.total_budget_cap_aed > 0 ? Math.round((Number(r.spent) / r.total_budget_cap_aed) * 1000) / 10 : 0 }));
}

export async function getCampaignDetail(db: Db, ws: string, id: string) {
  const c = await loadCampaign(db, ws, id);
  const product = await loadProduct(db, ws, c.product_id);
  const [adSets, creatives, approvals, history, metrics, economics, stock] = await Promise.all([
    db.query(`SELECT s.*, a.name AS audience_name FROM ad_sets s LEFT JOIN audiences a ON a.workspace_id = s.workspace_id AND a.id = s.audience_id WHERE s.workspace_id = $1 AND s.campaign_id = $2 ORDER BY s.created_at`, [ws, id]),
    db.query<CreativeRow>('SELECT * FROM creatives WHERE workspace_id = $1 AND campaign_id = $2 ORDER BY created_at', [ws, id]),
    db.query(`SELECT a.*, r.display_name AS requested_by_name, d.display_name AS decided_by_name FROM campaign_approvals a
              LEFT JOIN users r ON r.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by WHERE a.workspace_id = $1 AND a.campaign_id = $2 ORDER BY a.requested_at DESC`, [ws, id]),
    db.query(`SELECT e.*, u.display_name AS actor_name FROM campaign_status_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.workspace_id = $1 AND e.campaign_id = $2 ORDER BY e.id DESC`, [ws, id]),
    db.query(`SELECT spend_aed, impressions, clicks, conversions, revenue_aed FROM campaign_daily_metrics WHERE workspace_id = $1 AND campaign_id = $2 AND source = 'simulated'`, [ws, id]),
    campaignEconomics(db, ws, c.product_id),
    availableStock(db, ws, c.product_id),
  ]);

  const durationDays = Math.max(1, Math.round((Date.parse(c.end_date) - Date.parse(c.start_date)) / 86_400_000) + 1);
  const risks = evaluateCampaignRisks({ economics, productStatus: product.status, dailyBudgetAed: c.daily_budget_aed, totalCapAed: c.total_budget_cap_aed, durationDays });
  if (stock !== null && stock <= 0) risks.unshift({ severity: 'high', code: 'out_of_stock', message: 'No stock is available for this product. Advertising it would create orders you cannot fulfil.' });
  const totals = summarizeMetrics(metrics.rows.map((m) => ({ spendAed: Number(m.spend_aed), impressions: Number(m.impressions), clicks: Number(m.clicks), conversions: Number(m.conversions), revenueAed: Number(m.revenue_aed) })));

  return {
    campaign: mapCampaign(c),
    product: { id: product.id, sku: product.sku, name: product.name, category: product.category, description: product.description, priceAed: product.selling_price_aed, status: product.status, archived: Boolean(product.archived_at) },
    economics,
    risks,
    adSets: adSets.rows.map((s) => ({ id: s.id as string, name: s.name as string, audienceId: s.audience_id as string | null, audienceName: s.audience_name as string | null, dailyBudgetAed: s.daily_budget_aed as number })),
    creatives: creatives.rows.map((r) => mapCreative(r, product)),
    approvals: approvals.rows.map((a) => ({
      id: a.id as string, campaignVersion: a.campaign_version as number, decision: a.decision as string, requestedBy: a.requested_by_name as string | null, requestedAt: a.requested_at as string,
      requestedDailyAed: a.requested_daily_aed as number, requestedCapAed: a.requested_cap_aed as number, decidedBy: a.decided_by_name as string | null, decidedAt: a.decided_at as string | null,
      note: a.decision_note as string | null, acknowledgedRisks: a.acknowledged_risks as boolean, approvedDailyAed: a.approved_daily_aed as number | null, approvedCapAed: a.approved_cap_aed as number | null,
      invalidatedReason: a.invalidated_reason as string | null, consumedAt: a.consumed_at as string | null,
    })),
    statusHistory: history.rows.map((e) => ({ id: e.id as number, from: e.from_status as string | null, to: e.to_status as string, actor: (e.actor_name as string | null) ?? (e.actor_type === 'service' ? 'Automation' : 'System'), reason: e.reason as string | null, version: e.campaign_version as number, at: e.created_at as string })),
    simulated: { totals, spentAed: totals.spendAed, capUsedPct: c.total_budget_cap_aed > 0 ? Math.round((totals.spendAed / c.total_budget_cap_aed) * 1000) / 10 : 0, source: 'simulated' as const, notice: 'Simulated numbers for demonstration. They are not Meta account data.' },
  };
}

// ---- campaigns: editing ------------------------------------------------------------------------------------------------

export async function updateCampaign(db: Db, ws: string, id: string, patch: z.infer<typeof campaignPatch>, actor: Actor) {
  const current = await loadCampaign(db, ws, id);
  if (current.status === 'completed') throw new HttpError(409, 'A completed campaign cannot be changed.', 'campaign_completed');

  const next = {
    productId: patch.productId ?? current.product_id, objective: patch.objective ?? current.objective,
    daily: patch.dailyBudgetAed ?? current.daily_budget_aed, cap: patch.totalBudgetCapAed ?? current.total_budget_cap_aed,
    start: patch.startDate ?? current.start_date, end: patch.endDate ?? current.end_date,
  };
  const material = next.productId !== current.product_id || next.objective !== current.objective || next.daily !== current.daily_budget_aed
    || next.cap !== current.total_budget_cap_aed || next.start !== current.start_date || next.end !== current.end_date;

  if (material) {
    if (current.status === 'active') throw new HttpError(409, 'This campaign is active. Pause it before changing budgets, dates or product.', 'campaign_active');
    if (next.productId !== current.product_id) assertSellable(await loadProduct(db, ws, next.productId));
    if (next.start !== current.start_date || next.end !== current.end_date) assertDates(next.start, next.end);
    if (next.daily > next.cap) throw badRequest('Daily budget cannot exceed the total spend cap');
    if (next.daily !== current.daily_budget_aed || next.cap !== current.total_budget_cap_aed) await assertWithinLimits(db, ws, next.daily, next.cap, actor, id, 'update');
  }

  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (col: string, v: unknown) => { values.push(v); sets.push(`${col} = $${values.length + 2}`); };
    if (patch.name !== undefined) set('name', patch.name);
    if (patch.description !== undefined) set('description', patch.description);
    if (patch.objective !== undefined) set('objective', patch.objective);
    if (patch.productId !== undefined) set('product_id', patch.productId);
    if (patch.dailyBudgetAed !== undefined) set('daily_budget_aed', patch.dailyBudgetAed);
    if (patch.totalBudgetCapAed !== undefined) set('total_budget_cap_aed', patch.totalBudgetCapAed);
    if (patch.startDate !== undefined) set('start_date', patch.startDate);
    if (patch.endDate !== undefined) set('end_date', patch.endDate);
    if (material) {
      const changed = Object.keys(patch).filter((k) => !['name', 'description'].includes(k));
      await applyMaterialChange(client, ws, c, actor, `${changed.join(', ')} changed`);
      if (patch.dailyBudgetAed !== undefined) {
        // A single ad set that carried the whole budget follows the campaign budget; several ad sets must be adjusted by hand.
        const sets1 = await client.query<{ id: string; daily_budget_aed: number }>('SELECT id, daily_budget_aed FROM ad_sets WHERE workspace_id = $1 AND campaign_id = $2', [ws, id]);
        if (sets1.rows.length === 1 && sets1.rows[0]!.daily_budget_aed === c.daily_budget_aed) {
          await client.query('UPDATE ad_sets SET daily_budget_aed = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2', [ws, sets1.rows[0]!.id, patch.dailyBudgetAed]);
        }
      }
    }
    if (sets.length) await client.query(`UPDATE campaigns SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id, ...values]);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.updated', entityType: 'campaign', entityId: id, metadata: { fields: Object.keys(patch), material } });
  });
  return getCampaignDetail(db, ws, id);
}

export async function createAdSet(db: Db, ws: string, campaignId: string, input: { name: string; audienceId?: string | null; dailyBudgetAed: number }, actor: Actor) {
  await loadCampaign(db, ws, campaignId);
  await assertAudienceUsable(db, ws, input.audienceId);
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, campaignId);
    if (input.dailyBudgetAed > c.daily_budget_aed) throw badRequest('An ad set budget cannot exceed the campaign daily budget');
    await applyMaterialChange(client, ws, c, actor, 'An ad set was added');
    await client.query('INSERT INTO ad_sets (workspace_id, campaign_id, audience_id, name, daily_budget_aed) VALUES ($1,$2,$3,$4,$5)', [ws, campaignId, input.audienceId ?? null, input.name, input.dailyBudgetAed]);
    await audit(client, { workspaceId: ws, actor, action: 'adset.created', entityType: 'campaign', entityId: campaignId });
  });
  return getCampaignDetail(db, ws, campaignId);
}

async function assertAudienceUsable(db: Db, ws: string, audienceId: string | null | undefined) {
  if (!audienceId) return;
  const a = (await db.query<{ archived_at: string | null }>('SELECT archived_at FROM audiences WHERE workspace_id = $1 AND id = $2', [ws, audienceId])).rows[0];
  if (!a) throw notFound('Audience');
  if (a.archived_at) throw new HttpError(409, 'The audience is archived', 'archived');
}

export async function updateAdSet(db: Db, ws: string, adSetId: string, patch: z.infer<typeof adSetPatch>, actor: Actor) {
  const s = (await db.query<{ campaign_id: string; daily_budget_aed: number; audience_id: string | null; name: string }>('SELECT campaign_id, daily_budget_aed, audience_id, name FROM ad_sets WHERE workspace_id = $1 AND id = $2', [ws, adSetId])).rows[0];
  if (!s) throw notFound('Ad set');
  await assertAudienceUsable(db, ws, patch.audienceId);
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, s.campaign_id);
    const material = (patch.dailyBudgetAed !== undefined && patch.dailyBudgetAed !== s.daily_budget_aed) || (patch.audienceId !== undefined && patch.audienceId !== s.audience_id);
    if (patch.dailyBudgetAed !== undefined && patch.dailyBudgetAed > c.daily_budget_aed) throw badRequest('An ad set budget cannot exceed the campaign daily budget');
    if (material) await applyMaterialChange(client, ws, c, actor, 'An ad set was changed');
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (col: string, v: unknown) => { values.push(v); sets.push(`${col} = $${values.length + 2}`); };
    if (patch.name !== undefined) set('name', patch.name);
    if (patch.audienceId !== undefined) set('audience_id', patch.audienceId);
    if (patch.dailyBudgetAed !== undefined) set('daily_budget_aed', patch.dailyBudgetAed);
    await client.query(`UPDATE ad_sets SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, adSetId, ...values]);
    await audit(client, { workspaceId: ws, actor, action: 'adset.updated', entityType: 'campaign', entityId: s.campaign_id, metadata: { adSetId, fields: Object.keys(patch), material } });
  });
  return getCampaignDetail(db, ws, s.campaign_id);
}

// ---- creatives ------------------------------------------------------------------------------------------------------------

export async function createCreative(db: Db, ws: string, campaignId: string, input: CreativeInput, actor: Actor) {
  await loadCampaign(db, ws, campaignId);
  if (input.adSetId) {
    const ok = await db.query('SELECT 1 FROM ad_sets WHERE workspace_id = $1 AND id = $2 AND campaign_id = $3', [ws, input.adSetId, campaignId]);
    if (!ok.rows[0]) throw notFound('Ad set');
  }
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, campaignId);
    await applyMaterialChange(client, ws, c, actor, 'A creative was added');
    const adSetId = input.adSetId ?? (await client.query<{ id: string }>('SELECT id FROM ad_sets WHERE workspace_id = $1 AND campaign_id = $2 ORDER BY created_at LIMIT 1', [ws, campaignId])).rows[0]?.id ?? null;
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO creatives (workspace_id, campaign_id, ad_set_id, name, headline, primary_text, call_to_action, brief, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [ws, campaignId, adSetId, input.name, input.headline, input.primaryText, input.callToAction, input.brief ?? null, actor.userId ?? null]);
    await audit(client, { workspaceId: ws, actor, action: 'creative.created', entityType: 'campaign', entityId: campaignId, metadata: { creativeId: rows[0]!.id } });
  });
  return getCampaignDetail(db, ws, campaignId);
}

export async function updateCreative(db: Db, ws: string, creativeId: string, patch: z.infer<typeof creativePatch>, actor: Actor) {
  const cur = (await db.query<CreativeRow & { campaign_id: string }>('SELECT * FROM creatives WHERE workspace_id = $1 AND id = $2', [ws, creativeId])).rows[0];
  if (!cur) throw notFound('Creative');
  if (patch.adSetId) {
    const ok = await db.query('SELECT 1 FROM ad_sets WHERE workspace_id = $1 AND id = $2 AND campaign_id = $3', [ws, patch.adSetId, cur.campaign_id]);
    if (!ok.rows[0]) throw notFound('Ad set');
  }
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, cur.campaign_id);
    // Name and the internal brief do not change what runs; everything else does.
    const material = ['headline', 'primaryText', 'callToAction', 'adSetId'].some((k) => {
      const v = (patch as Record<string, unknown>)[k];
      const old = ({ headline: cur.headline, primaryText: cur.primary_text, callToAction: cur.call_to_action, adSetId: cur.ad_set_id } as Record<string, unknown>)[k];
      return v !== undefined && v !== old;
    });
    if (material) await applyMaterialChange(client, ws, c, actor, 'A creative was edited');
    const cols: Record<string, string> = { name: 'name', headline: 'headline', primaryText: 'primary_text', callToAction: 'call_to_action', brief: 'brief', adSetId: 'ad_set_id' };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [k, col] of Object.entries(cols)) {
      const v = (patch as Record<string, unknown>)[k];
      if (v !== undefined) { values.push(v); sets.push(`${col} = $${values.length + 2}`); }
    }
    await client.query(`UPDATE creatives SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, creativeId, ...values]);
    await audit(client, { workspaceId: ws, actor, action: 'creative.updated', entityType: 'campaign', entityId: cur.campaign_id, metadata: { creativeId, fields: Object.keys(patch), material } });
  });
  return getCampaignDetail(db, ws, cur.campaign_id);
}

export async function setCreativeArchived(db: Db, ws: string, creativeId: string, archived: boolean, actor: Actor) {
  const cur = (await db.query<{ campaign_id: string }>('SELECT campaign_id FROM creatives WHERE workspace_id = $1 AND id = $2', [ws, creativeId])).rows[0];
  if (!cur) throw notFound('Creative');
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, cur.campaign_id);
    await applyMaterialChange(client, ws, c, actor, archived ? 'A creative was archived' : 'A creative was restored');
    await client.query(`UPDATE creatives SET status = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, creativeId, archived ? 'archived' : 'active']);
    await audit(client, { workspaceId: ws, actor, action: archived ? 'creative.archived' : 'creative.restored', entityType: 'campaign', entityId: cur.campaign_id, metadata: { creativeId } });
  });
  return getCampaignDetail(db, ws, cur.campaign_id);
}

// ---- lifecycle: submit, approve, reject --------------------------------------------------------------------------------------

/** Everything that must be true before a person is asked to approve spending. */
async function readinessProblems(db: Db | Tx, ws: string, c: CampaignRow, product: ProductRow) {
  const [adSets, creatives] = await Promise.all([
    db.query<{ id: string; audience_id: string | null; daily_budget_aed: number; name: string }>('SELECT id, audience_id, daily_budget_aed, name FROM ad_sets WHERE workspace_id = $1 AND campaign_id = $2', [ws, c.id]),
    db.query<CreativeRow>(`SELECT * FROM creatives WHERE workspace_id = $1 AND campaign_id = $2 AND status = 'active'`, [ws, c.id]),
  ]);
  const problems: string[] = [];
  if (adSets.rows.length === 0) problems.push('Add at least one ad set.');
  for (const s of adSets.rows) if (!s.audience_id) problems.push(`Ad set "${s.name}" has no audience.`);
  const adSetTotal = adSets.rows.reduce((a, s) => a + s.daily_budget_aed, 0);
  if (adSetTotal > c.daily_budget_aed + 0.005) problems.push(`Ad set budgets add up to AED ${adSetTotal.toFixed(2)}, above the campaign daily budget of AED ${c.daily_budget_aed.toFixed(2)}.`);
  if (creatives.rows.length === 0) problems.push('Add at least one active creative.');
  const blocked: { creativeId: string; name: string; issues: ClaimIssue[] }[] = [];
  for (const r of creatives.rows) {
    const a = analyzeClaims(`${r.headline} ${r.primary_text}`, claimProduct(product));
    if (!a.ok) blocked.push({ creativeId: r.id, name: r.name, issues: a.issues.filter((i) => i.severity === 'block') });
  }
  return { problems, blocked };
}

export async function submitForApproval(db: Db, ws: string, id: string, actor: Actor) {
  const c0 = await loadCampaign(db, ws, id);
  const product = await loadProduct(db, ws, c0.product_id);
  assertSellable(product);
  if (c0.status !== 'draft') throw new HttpError(409, `Only a draft can be submitted. This campaign is ${c0.status.replace('_', ' ')}.`, 'invalid_state');
  assertDates(c0.start_date, c0.end_date);
  await assertWithinLimits(db, ws, c0.daily_budget_aed, c0.total_budget_cap_aed, actor, id, 'submit');
  const { problems, blocked } = await readinessProblems(db, ws, c0, product);
  if (problems.length) throw new HttpError(422, `Not ready for approval: ${problems.join(' ')}`, 'not_ready', { problems });
  if (blocked.length) throw new HttpError(422, 'Some ad copy makes claims the catalogue cannot support. Edit the copy, then submit again.', 'unsupported_claims', { creatives: blocked });

  const economics = await campaignEconomics(db, ws, c0.product_id);
  const durationDays = Math.max(1, Math.round((Date.parse(c0.end_date) - Date.parse(c0.start_date)) / 86_400_000) + 1);
  const risks = evaluateCampaignRisks({ economics, productStatus: product.status, dailyBudgetAed: c0.daily_budget_aed, totalCapAed: c0.total_budget_cap_aed, durationDays });

  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    if (c.status !== 'draft') throw new HttpError(409, 'The campaign changed while it was being submitted. Reload and try again.', 'invalid_state');
    await client.query(
      `INSERT INTO campaign_approvals (workspace_id, campaign_id, campaign_version, requested_by, requested_daily_aed, requested_cap_aed, risk_snapshot) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ws, id, c.version, actor.userId ?? null, c.daily_budget_aed, c.total_budget_cap_aed, JSON.stringify(risks)]);
    await client.query(`UPDATE campaigns SET status = 'pending_approval', updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id]);
    await recordStatus(client, ws, id, 'draft', 'pending_approval', actor, 'Submitted for approval', c.version);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.submitted', entityType: 'campaign', entityId: id, metadata: { version: c.version, daily: c.daily_budget_aed, cap: c.total_budget_cap_aed, risks: risks.length } });
  });
  return getCampaignDetail(db, ws, id);
}

export async function approveCampaign(db: Db, ws: string, id: string, input: { note?: string; acknowledgeRisks: boolean }, role: Role, actor: Actor) {
  await requireApprover(role, db, ws, actor, 'approve', id);
  const c0 = await loadCampaign(db, ws, id);
  const product = await loadProduct(db, ws, c0.product_id);
  assertSellable(product);
  if (c0.status !== 'pending_approval') throw new HttpError(409, `This campaign is ${c0.status.replace('_', ' ')}, not waiting for approval.`, 'invalid_state');
  await assertWithinLimits(db, ws, c0.daily_budget_aed, c0.total_budget_cap_aed, actor, id, 'approve');

  const { problems, blocked } = await readinessProblems(db, ws, c0, product);
  if (problems.length || blocked.length) throw new HttpError(422, 'The campaign no longer passes the pre-approval checks (for example a price changed). Edit it and submit again.', 'not_ready', { problems, creatives: blocked });

  const economics = await campaignEconomics(db, ws, c0.product_id);
  const durationDays = Math.max(1, Math.round((Date.parse(c0.end_date) - Date.parse(c0.start_date)) / 86_400_000) + 1);
  const risks = evaluateCampaignRisks({ economics, productStatus: product.status, dailyBudgetAed: c0.daily_budget_aed, totalCapAed: c0.total_budget_cap_aed, durationDays });
  const high = risks.filter((r) => r.severity === 'high');
  if (high.length > 0 && !input.acknowledgeRisks) {
    throw new HttpError(422, 'This campaign has high-severity risks. Read them and confirm you accept them to approve.', 'risks_not_acknowledged', { risks: high });
  }

  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    if (c.status !== 'pending_approval') throw new HttpError(409, 'The campaign changed while it was being approved. Reload and review it again.', 'invalid_state');
    const { rows } = await client.query<{ id: string }>(
      `UPDATE campaign_approvals SET decision = 'approved', decided_by = $4, decided_at = now(), decision_note = $5, acknowledged_risks = $6, approved_daily_aed = $7, approved_cap_aed = $8
       WHERE workspace_id = $1 AND campaign_id = $2 AND campaign_version = $3 AND decision = 'pending' RETURNING id`,
      [ws, id, c.version, actor.userId ?? null, input.note ?? null, input.acknowledgeRisks, c.daily_budget_aed, c.total_budget_cap_aed]);
    if (!rows[0]) throw new HttpError(409, 'There is no pending approval request for the current version of this campaign. Submit it again.', 'stale_approval_request');
    await client.query(`UPDATE campaigns SET status = 'approved', updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id]);
    await recordStatus(client, ws, id, 'pending_approval', 'approved', actor, input.note ?? 'Approved', c.version);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.approved', entityType: 'campaign', entityId: id,
      metadata: { approvalId: rows[0].id, version: c.version, approvedDaily: c.daily_budget_aed, approvedCap: c.total_budget_cap_aed, acknowledgedRisks: input.acknowledgeRisks, highRisks: high.length } });
  });
  return getCampaignDetail(db, ws, id);
}

export async function rejectCampaign(db: Db, ws: string, id: string, reason: string, role: Role, actor: Actor) {
  await requireApprover(role, db, ws, actor, 'reject', id);
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    if (c.status !== 'pending_approval') throw new HttpError(409, `This campaign is ${c.status.replace('_', ' ')}, not waiting for approval.`, 'invalid_state');
    await client.query(
      `UPDATE campaign_approvals SET decision = 'rejected', decided_by = $3, decided_at = now(), decision_note = $4 WHERE workspace_id = $1 AND campaign_id = $2 AND decision = 'pending'`,
      [ws, id, actor.userId ?? null, reason]);
    await client.query(`UPDATE campaigns SET status = 'draft', updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id]);
    await recordStatus(client, ws, id, 'pending_approval', 'draft', actor, `Rejected: ${reason}`, c.version);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.rejected', entityType: 'campaign', entityId: id, metadata: { reason, version: c.version } });
  });
  return getCampaignDetail(db, ws, id);
}

// ---- lifecycle: activate, pause, resume, complete --------------------------------------------------------------------------------

function providerErrorToHttp(deps: MarketingDeps, e: unknown): never {
  if (e instanceof MarketingProviderError) {
    const message = e.code === 'unavailable' ? 'The advertising provider did not accept the request. Nothing was changed. Try again.' : e.message;
    throw new HttpError(502, message, 'provider_error');
  }
  throw e;
}

async function providerFor(deps: MarketingDeps, ws: string): Promise<MarketingProvider> {
  const { rows } = await deps.db.query<{ mode: string }>(`SELECT mode FROM integration_status WHERE workspace_id = $1 AND provider = 'meta_ads'`, [ws]);
  return deps.providers.forMode(rows[0]?.mode);
}

async function publishRequest(client: Tx | Db, ws: string, c: CampaignRow, product: ProductRow, key: string) {
  const [sets, creatives] = await Promise.all([
    client.query(`SELECT s.name, s.daily_budget_aed, a.age_min, a.age_max, a.genders, a.locations, a.interests FROM ad_sets s LEFT JOIN audiences a ON a.workspace_id = s.workspace_id AND a.id = s.audience_id WHERE s.workspace_id = $1 AND s.campaign_id = $2`, [ws, c.id]),
    client.query(`SELECT headline, primary_text, call_to_action FROM creatives WHERE workspace_id = $1 AND campaign_id = $2 AND status = 'active'`, [ws, c.id]),
  ]);
  return {
    campaignId: c.id, name: c.name, objective: c.objective, dailyBudgetAed: c.daily_budget_aed, totalBudgetCapAed: c.total_budget_cap_aed, startDate: c.start_date, endDate: c.end_date, productName: product.name,
    adSets: sets.rows.map((s) => ({ name: s.name as string, dailyBudgetAed: s.daily_budget_aed as number, audience: s.age_min === null ? null : { ageMin: s.age_min as number, ageMax: s.age_max as number, genders: s.genders as string[], locations: s.locations as string[], interests: s.interests as string[] } })),
    creatives: creatives.rows.map((r) => ({ headline: r.headline as string, primaryText: r.primary_text as string, callToAction: r.call_to_action as string })),
    idempotencyKey: key,
  };
}

async function refuseActivation(deps: MarketingDeps, ws: string, c: CampaignRow, actor: Actor, status: number, code: string, message: string, details?: unknown): Promise<never> {
  await audit(deps.db, { workspaceId: ws, actor, action: 'campaign.activation_refused', entityType: 'campaign', entityId: c.id, metadata: { code, status: c.status, version: c.version } });
  throw new HttpError(status, message, code, details);
}

export async function activateCampaign(deps: MarketingDeps, ws: string, id: string, role: Role, actor: Actor) {
  const { db } = deps;
  await requireApprover(role, db, ws, actor, 'activate', id);
  const c0 = await loadCampaign(db, ws, id);
  const product = await loadProduct(db, ws, c0.product_id);

  if (c0.status === 'active') return refuseActivation(deps, ws, c0, actor, 409, 'already_active', 'This campaign is already active. Activating it again would repeat the spend authorisation.');
  if (c0.status !== 'approved') return refuseActivation(deps, ws, c0, actor, 409, 'not_approved', `This campaign is ${c0.status.replace('_', ' ')}. It must be approved before it can be activated.`);
  if (product.archived_at || product.status === 'rejected') return refuseActivation(deps, ws, c0, actor, 409, 'product_unavailable', `"${product.name}" can no longer be advertised.`);

  // The copy and prices must still match the catalogue today. If not, the approval no longer describes what would run.
  const { problems, blocked } = await readinessProblems(db, ws, c0, product);
  if (problems.length || blocked.length) {
    await withTx(db, async (client) => {
      const c = await lockCampaign(client, ws, id);
      if (c.status === 'approved') await applyMaterialChange(client, ws, c, actor, 'The creatives no longer match the catalogue');
    });
    await audit(db, { workspaceId: ws, actor, action: 'campaign.activation_refused', entityType: 'campaign', entityId: id, metadata: { code: 'stale_creative' } });
    throw new HttpError(409, 'A price or product detail changed since approval, so the approval was withdrawn. Edit the creatives and submit again.', 'stale_creative', { problems, creatives: blocked });
  }
  const today = todayDubai();
  if (c0.end_date < today) return refuseActivation(deps, ws, c0, actor, 422, 'dates_in_past', 'The end date has passed. Update the dates and get approval again.');
  await assertActiveBudgetRoom(db, ws, id, c0.daily_budget_aed, actor, db);

  const provider = await providerFor(deps, ws);
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    // Re-check under the row lock: a concurrent activation or edit may have won.
    if (c.status === 'active') throw new HttpError(409, 'This campaign is already active. Activating it again would repeat the spend authorisation.', 'already_active');
    if (c.status !== 'approved') throw new HttpError(409, `This campaign is ${c.status.replace('_', ' ')}.`, 'not_approved');
    const approval = (await client.query<{ id: string; approved_daily_aed: number; approved_cap_aed: number }>(
      `SELECT id, approved_daily_aed, approved_cap_aed FROM campaign_approvals WHERE workspace_id = $1 AND campaign_id = $2 AND decision = 'approved' AND campaign_version = $3 FOR UPDATE`, [ws, id, c.version])).rows[0];
    if (!approval) throw new HttpError(409, 'There is no valid approval for the current version of this campaign.', 'no_valid_approval');
    if (Number(approval.approved_daily_aed) !== Number(c.daily_budget_aed) || Number(approval.approved_cap_aed) !== Number(c.total_budget_cap_aed)) {
      throw new HttpError(409, 'The budget differs from what was approved. Submit it for approval again.', 'no_valid_approval');
    }
    let result;
    try {
      result = await provider.activateCampaign(await publishRequest(client, ws, c, product, `activate-${id}-v${c.version}`));
    } catch (e) {
      await audit(db, { workspaceId: ws, actor, action: 'campaign.activation_failed', entityType: 'campaign', entityId: id, metadata: { provider: provider.name, code: (e as { code?: string }).code } });
      return providerErrorToHttp(deps, e);
    }
    const consumed = await client.query(`UPDATE campaign_approvals SET decision = 'consumed', consumed_at = now() WHERE id = $1 AND decision = 'approved'`, [approval.id]);
    if (consumed.rowCount !== 1) throw new HttpError(409, 'This approval has already been used.', 'approval_used');
    await client.query(
      `UPDATE campaigns SET status = 'active', provider = $3, external_id = $4, authorized_approval_id = $5, authorized_version = $6, activated_at = COALESCE(activated_at, now()), updated_at = now()
       WHERE workspace_id = $1 AND id = $2`, [ws, id, provider.name, result.externalId, approval.id, c.version]);
    await recordStatus(client, ws, id, 'approved', 'active', actor, result.delivery === 'simulated' ? 'Activated (simulated: nothing was published and no money is spent)' : 'Activated', c.version);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.activated', entityType: 'campaign', entityId: id,
      metadata: { approvalId: approval.id, version: c.version, approvedDaily: approval.approved_daily_aed, approvedCap: approval.approved_cap_aed, provider: provider.name, delivery: result.delivery } });
  });
  return getCampaignDetail(db, ws, id);
}

export async function pauseCampaign(deps: MarketingDeps, ws: string, id: string, reason: string | undefined, actor: Actor) {
  const { db } = deps;
  const provider = await providerFor(deps, ws);
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    if (c.status !== 'active') throw new HttpError(409, `Only an active campaign can be paused. This one is ${c.status.replace('_', ' ')}.`, 'invalid_state');
    try { await provider.pauseCampaign(c.external_id, `pause-${id}-${Date.now()}`); } catch (e) { return providerErrorToHttp(deps, e); }
    await client.query(`UPDATE campaigns SET status = 'paused', updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id]);
    await recordStatus(client, ws, id, 'active', 'paused', actor, reason ?? 'Paused', c.version);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.paused', entityType: 'campaign', entityId: id, metadata: { reason: reason ?? null } });
  });
  return getCampaignDetail(db, ws, id);
}

export async function resumeCampaign(deps: MarketingDeps, ws: string, id: string, role: Role, actor: Actor) {
  const { db } = deps;
  await requireApprover(role, db, ws, actor, 'resume', id);
  const c0 = await loadCampaign(db, ws, id);
  const product = await loadProduct(db, ws, c0.product_id);
  if (c0.status !== 'paused') throw new HttpError(409, `Only a paused campaign can be resumed. This one is ${c0.status.replace('_', ' ')}.`, 'invalid_state');
  if (c0.authorized_version !== c0.version || !c0.authorized_approval_id) throw new HttpError(409, 'The approval for this campaign no longer applies. Submit it for approval again.', 'no_valid_approval');
  assertSellable(product);
  const { problems, blocked } = await readinessProblems(db, ws, c0, product);
  if (problems.length || blocked.length) {
    await withTx(db, async (client) => { const c = await lockCampaign(client, ws, id); if (c.status === 'paused') await applyMaterialChange(client, ws, c, actor, 'The creatives no longer match the catalogue'); });
    throw new HttpError(409, 'A price or product detail changed, so the approval was withdrawn. Edit the creatives and submit again.', 'stale_creative', { problems, creatives: blocked });
  }
  const spent = (await db.query<{ s: number }>(`SELECT COALESCE(sum(spend_aed), 0) AS s FROM campaign_daily_metrics WHERE workspace_id = $1 AND campaign_id = $2 AND source = 'simulated'`, [ws, id])).rows[0]!.s;
  if (Number(spent) >= c0.total_budget_cap_aed) throw new HttpError(409, 'The total spend cap has been reached. Raise the cap and get approval again to continue.', 'cap_reached');
  if (c0.end_date < todayDubai()) throw new HttpError(422, 'The end date has passed. Update the dates and get approval again.', 'dates_in_past');
  await assertActiveBudgetRoom(db, ws, id, c0.daily_budget_aed, actor, db);

  const provider = await providerFor(deps, ws);
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    if (c.status !== 'paused') throw new HttpError(409, 'The campaign changed. Reload and try again.', 'invalid_state');
    try { await provider.resumeCampaign(c.external_id, `resume-${id}-${Date.now()}`); } catch (e) { return providerErrorToHttp(deps, e); }
    await client.query(`UPDATE campaigns SET status = 'active', updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id]);
    await recordStatus(client, ws, id, 'paused', 'active', actor, 'Resumed', c.version);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.resumed', entityType: 'campaign', entityId: id, metadata: { version: c.version } });
  });
  return getCampaignDetail(db, ws, id);
}

export async function completeCampaign(deps: MarketingDeps, ws: string, id: string, role: Role, actor: Actor, reason = 'Completed') {
  const { db } = deps;
  await requireApprover(role, db, ws, actor, 'complete', id);
  const provider = await providerFor(deps, ws);
  await withTx(db, async (client) => {
    const c = await lockCampaign(client, ws, id);
    if (c.status !== 'active' && c.status !== 'paused') throw new HttpError(409, `Only an active or paused campaign can be completed. This one is ${c.status.replace('_', ' ')}.`, 'invalid_state');
    try { await provider.completeCampaign(c.external_id, `complete-${id}`); } catch (e) { return providerErrorToHttp(deps, e); }
    await client.query(`UPDATE campaigns SET status = 'completed', completed_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id]);
    await recordStatus(client, ws, id, c.status, 'completed', actor, reason, c.version);
    await audit(client, { workspaceId: ws, actor, action: 'campaign.completed', entityType: 'campaign', entityId: id, metadata: { reason } });
  });
  return getCampaignDetail(db, ws, id);
}

export async function marketingSummary(db: Db, ws: string) {
  const [counts, spend] = await Promise.all([
    db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM campaigns WHERE workspace_id = $1 GROUP BY status', [ws]),
    db.query<{ spent: number; cap: number }>(
      `SELECT COALESCE((SELECT sum(m.spend_aed) FROM campaign_daily_metrics m JOIN campaigns c ON c.workspace_id = m.workspace_id AND c.id = m.campaign_id
                         WHERE m.workspace_id = $1 AND m.source = 'simulated' AND c.status IN ('active','paused')), 0) AS spent,
              COALESCE((SELECT sum(total_budget_cap_aed) FROM campaigns WHERE workspace_id = $1 AND status IN ('active','paused')), 0) AS cap`, [ws]),
  ]);
  return {
    byStatus: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])) as Partial<Record<CampaignStatus, number>>,
    simulatedSpendAed: Number(spend.rows[0]!.spent), liveCapAed: Number(spend.rows[0]!.cap), source: 'simulated' as const,
  };
}
