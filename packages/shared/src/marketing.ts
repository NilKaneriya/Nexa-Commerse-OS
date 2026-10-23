import { z } from 'zod';

// ---- vocabulary --------------------------------------------------------------------

export const CAMPAIGN_OBJECTIVES = ['sales', 'leads', 'traffic', 'awareness'] as const;
export const campaignObjective = z.enum(CAMPAIGN_OBJECTIVES);
export type CampaignObjective = z.infer<typeof campaignObjective>;
export const OBJECTIVE_LABEL: Record<CampaignObjective, string> = { sales: 'Sales', leads: 'Leads', traffic: 'Website traffic', awareness: 'Awareness' };

/** Draft -> Pending approval -> Approved -> Active (simulated) -> Paused / Completed. */
export const CAMPAIGN_STATUSES = ['draft', 'pending_approval', 'approved', 'active', 'paused', 'completed'] as const;
export const campaignStatus = z.enum(CAMPAIGN_STATUSES);
export type CampaignStatus = z.infer<typeof campaignStatus>;
export const STATUS_LABEL: Record<CampaignStatus, string> = {
  draft: 'Draft', pending_approval: 'Pending approval', approved: 'Approved', active: 'Active (simulated)', paused: 'Paused', completed: 'Completed',
};

export const CALLS_TO_ACTION = ['SHOP_NOW', 'LEARN_MORE', 'MESSAGE_US', 'SIGN_UP'] as const;
export const callToAction = z.enum(CALLS_TO_ACTION);
export const CTA_LABEL: Record<(typeof CALLS_TO_ACTION)[number], string> = { SHOP_NOW: 'Shop now', LEARN_MORE: 'Learn more', MESSAGE_US: 'Message us', SIGN_UP: 'Sign up' };

export const UAE_LOCATIONS = ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Ras Al Khaimah', 'Fujairah', 'Umm Al Quwain', 'All UAE'] as const;

// ---- input schemas ----------------------------------------------------------------------

const money = z.number().positive().max(10_000_000);
const isoDate = z.string().date();

export const audienceInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  ageMin: z.number().int().min(18).max(65).default(18),
  ageMax: z.number().int().min(18).max(65).default(65),
  genders: z.array(z.enum(['all', 'female', 'male'])).min(1).default(['all']),
  locations: z.array(z.enum(UAE_LOCATIONS)).min(1).default(['All UAE']),
  interests: z.array(z.string().trim().min(1).max(60)).max(15).default([]),
  rationale: z.string().trim().max(600).nullable().optional(),
}).refine((v) => v.ageMin <= v.ageMax, { message: 'Minimum age cannot be above maximum age', path: ['ageMin'] });
export type AudienceInput = z.infer<typeof audienceInput>;

export const audiencePatch = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  ageMin: z.number().int().min(18).max(65).optional(),
  ageMax: z.number().int().min(18).max(65).optional(),
  genders: z.array(z.enum(['all', 'female', 'male'])).min(1).optional(),
  locations: z.array(z.enum(UAE_LOCATIONS)).min(1).optional(),
  interests: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
  rationale: z.string().trim().max(600).nullable().optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

export const creativeInput = z.object({
  name: z.string().trim().min(1).max(120),
  headline: z.string().trim().min(1).max(40),
  primaryText: z.string().trim().min(1).max(500),
  callToAction: callToAction.default('SHOP_NOW'),
  brief: z.string().trim().max(1500).nullable().optional(),
  adSetId: z.string().uuid().nullable().optional(),
});
export type CreativeInput = z.infer<typeof creativeInput>;

export const creativePatch = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  headline: z.string().trim().min(1).max(40).optional(),
  primaryText: z.string().trim().min(1).max(500).optional(),
  callToAction: callToAction.optional(),
  brief: z.string().trim().max(1500).nullable().optional(),
  adSetId: z.string().uuid().nullable().optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

export const adSetInput = z.object({
  name: z.string().trim().min(1).max(120),
  audienceId: z.string().uuid().nullable().optional(),
  dailyBudgetAed: money,
});
export const adSetPatch = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  audienceId: z.string().uuid().nullable().optional(),
  dailyBudgetAed: money.optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

export const campaignInput = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).nullable().optional(),
  objective: campaignObjective,
  productId: z.string().uuid(),
  dailyBudgetAed: money,
  totalBudgetCapAed: money,
  startDate: isoDate,
  endDate: isoDate,
  /** Optional starting content, usually from the planner. Creatives are validated like any other. */
  audience: audienceInput.optional(),
  audienceId: z.string().uuid().optional(),
  creatives: z.array(creativeInput.omit({ adSetId: true })).max(10).default([]),
  planner: z.object({ provider: z.string().max(60), assumptions: z.array(z.string().max(300)).max(30), missingInformation: z.array(z.string().max(300)).max(30) }).optional(),
}).superRefine((v, ctx) => {
  if (v.endDate < v.startDate) ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'End date cannot be before the start date' });
  if (v.dailyBudgetAed > v.totalBudgetCapAed) ctx.addIssue({ code: 'custom', path: ['dailyBudgetAed'], message: 'Daily budget cannot exceed the total spend cap' });
  if (v.audience && v.audienceId) ctx.addIssue({ code: 'custom', path: ['audienceId'], message: 'Provide either a new audience or an existing audience, not both' });
});
export type CampaignInput = z.infer<typeof campaignInput>;

export const campaignPatch = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  objective: campaignObjective.optional(),
  productId: z.string().uuid().optional(),
  dailyBudgetAed: money.optional(),
  totalBudgetCapAed: money.optional(),
  startDate: isoDate.optional(),
  endDate: isoDate.optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

export const planRequest = z.object({
  productId: z.string().uuid(),
  objective: campaignObjective.default('sales'),
  dailyBudgetAed: money.optional(),
  durationDays: z.number().int().min(1).max(90).optional(),
});
export type PlanRequest = z.infer<typeof planRequest>;

export const approveInput = z.object({
  note: z.string().trim().max(500).optional(),
  /** Required when the campaign has high-severity risk warnings: the approver confirms they have read them. */
  acknowledgeRisks: z.boolean().default(false),
});
export const rejectInput = z.object({ reason: z.string().trim().min(3).max(500) });
export const pauseInput = z.object({ reason: z.string().trim().max(300).optional() });

export const marketingSettingsPatch = z.object({
  maxCampaignDailyAed: money.optional(),
  maxCampaignTotalAed: money.optional(),
  maxActiveDailyAed: money.optional(),
  alertThresholdPct: z.number().int().min(10).max(99).optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

// ---- claim analysis ---------------------------------------------------------------------------

export interface ClaimIssue {
  code: 'ungrounded_price' | 'foreign_currency' | 'discount_claim' | 'free_delivery' | 'guarantee' | 'superlative' | 'scarcity' | 'health_claim' | 'certification' | 'unverified_feature';
  severity: 'block' | 'warn';
  match: string;
  message: string;
}

export interface ClaimProduct {
  name: string;
  category?: string | null;
  description?: string | null;
  /** Current selling price in AED including VAT, from the catalogue. */
  priceAed: number;
}

const BLOCK_RULES: { code: ClaimIssue['code']; re: RegExp; message: string }[] = [
  { code: 'discount_claim', re: /\b\d{1,3}\s?%\s?(?:off|discount)\b|\bdiscounts?\b|\bsale\b|\bsave\b|\bon offer\b|\bspecial offer\b|\bpromo(?:tion)?\b|\bdeals?\b|\bcheapest\b|\blowest price\b|\bbest price\b|\bprice drop\b|\bclearance\b/gi, message: 'The catalogue holds no discount or offer data, so this price claim is unsupported.' },
  { code: 'free_delivery', re: /\bfree\s+(?:delivery|shipping)\b|\bships?\s+free\b|\bsame[- ]day delivery\b|\bnext[- ]day delivery\b|\bfast delivery\b/gi, message: 'No delivery policy is on file, so delivery claims are unsupported.' },
  { code: 'guarantee', re: /\bguarantee[sd]?\b|\bwarrant(?:y|ies)\b|\bmoney[- ]back\b|\brisk[- ]free\b|\b100\s?%/gi, message: 'No warranty or guarantee terms are on file.' },
  { code: 'superlative', re: /\bbest\b|#\s?1\b|\bnumber one\b|\btop[- ]rated\b|\bunbeatable\b|\bunmatched\b|\bworld'?s\b/gi, message: 'Superlatives such as "best" cannot be backed by catalogue data.' },
  { code: 'scarcity', re: /\blimited (?:stock|time|offer|edition)\b|\bwhile (?:stocks|supplies) last\b|\bonly \d+ left\b|\bhurry\b|\bselling fast\b|\blast chance\b|\bin stock\b|\bsold out\b/gi, message: 'Stock and urgency claims need real stock data.' },
  { code: 'health_claim', re: /\b(?:cure[sd]?|treat(?:s|ment)?|heal(?:s|ing)?|clinically|medical[- ]grade|doctor|therap(?:y|eutic)|pain relief|relieves? pain|anti[- ]aging|detox)\b/gi, message: 'Health claims are restricted and unsupported by the catalogue.' },
  { code: 'certification', re: /\bcertified\b|\bapproved by\b|\bofficial(?:ly)?\b|\b100\s?% authentic\b|\bgenuine\b/gi, message: 'No certification or authenticity records are on file.' },
];

/** Unverified product-feature words. A warning, not a block, because the product may genuinely have them: add them to the product description to make them supported. */
const FEATURE_WORDS = ['waterproof', 'water-resistant', 'durable', 'long-lasting', 'premium', 'high quality', 'high-quality', 'wireless', 'rechargeable', 'portable', 'lightweight', 'ergonomic', 'eco-friendly', 'bpa-free', 'shockproof', 'unbreakable'];

const AED_AMOUNT = [/(?:AED|Dhs?\.?|dirhams?)\s*([\d][\d,]*(?:\.\d+)?)/gi, /([\d][\d,]*(?:\.\d+)?)\s*(?:AED|Dhs?\b|dirhams?)/gi];
const FOREIGN = /(?:USD|EUR|GBP|\$|€|£)\s*\d|\d\s*(?:USD|EUR|GBP)\b/gi;

/**
 * Checks ad text against what the catalogue actually supports. `block` issues stop a campaign being submitted for
 * approval. `warn` issues are shown to the reviewer. Text that appears in the product name or description is
 * considered supported (the owner wrote it in the catalogue).
 */
export function analyzeClaims(text: string, product: ClaimProduct): { ok: boolean; issues: ClaimIssue[] } {
  const issues: ClaimIssue[] = [];
  const support = `${product.name} ${product.category ?? ''} ${product.description ?? ''}`.toLowerCase();
  const supported = (m: string) => support.includes(m.toLowerCase());

  for (const re of AED_AMOUNT) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const amount = Number(m[1]!.replace(/,/g, ''));
      if (Math.abs(amount - product.priceAed) >= 0.005) {
        issues.push({ code: 'ungrounded_price', severity: 'block', match: m[0].trim(), message: `AED ${amount.toFixed(2)} is not the current catalogue price (AED ${product.priceAed.toFixed(2)}).` });
      }
    }
  }
  for (const m of text.matchAll(new RegExp(FOREIGN.source, FOREIGN.flags))) {
    issues.push({ code: 'foreign_currency', severity: 'block', match: m[0].trim(), message: 'Prices are only sold in AED.' });
  }
  for (const rule of BLOCK_RULES) {
    for (const m of text.matchAll(new RegExp(rule.re.source, rule.re.flags))) {
      if (supported(m[0])) continue;
      issues.push({ code: rule.code, severity: 'block', match: m[0].trim(), message: rule.message });
    }
  }
  const lower = text.toLowerCase();
  for (const w of FEATURE_WORDS) {
    if (lower.includes(w) && !supported(w)) {
      issues.push({ code: 'unverified_feature', severity: 'warn', match: w, message: `"${w}" is not in this product's catalogue entry. Add it to the description if it is true.` });
    }
  }
  const seen = new Set<string>();
  const unique = issues.filter((i) => { const k = `${i.code}|${i.match.toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { ok: !unique.some((i) => i.severity === 'block'), issues: unique };
}

// ---- risks and budget -------------------------------------------------------------------------

export interface EconomicsView {
  breakEvenCpaAed: number;
  estimatedCpaAed: number | null;
  grossMarginPct: number;
  expectedProfitAed: number;
  /** Share of score inputs backed by verified data, 0..1. */
  confidence: number;
}

export interface RiskItem {
  severity: 'high' | 'medium' | 'info';
  code: string;
  message: string;
}

export interface RiskInput {
  economics: EconomicsView | null;
  productStatus: string;
  dailyBudgetAed: number;
  totalCapAed: number;
  durationDays: number;
}

/** Margin and budget warnings derived from the product economics already in the database. Nothing here is a prediction. */
export function evaluateCampaignRisks(i: RiskInput): RiskItem[] {
  const out: RiskItem[] = [];
  const e = i.economics;
  if (!e) {
    out.push({ severity: 'high', code: 'unknown_profitability', message: 'No supplier quote exists for this product, so landed cost, margin and break-even CPA are unknown. Add a quote before spending.' });
  } else {
    if (e.expectedProfitAed <= 0) {
      out.push({ severity: 'high', code: 'negative_unit_economics', message: `Each order is expected to lose money before any advertising (expected profit AED ${e.expectedProfitAed.toFixed(2)}). Advertising cannot make it profitable.` });
    } else if (e.estimatedCpaAed !== null && e.estimatedCpaAed > e.breakEvenCpaAed) {
      out.push({ severity: 'high', code: 'cpa_above_breakeven', message: `Estimated CPA AED ${e.estimatedCpaAed.toFixed(2)} is above the break-even CPA AED ${e.breakEvenCpaAed.toFixed(2)}. At these assumptions each order loses AED ${(e.estimatedCpaAed - e.breakEvenCpaAed).toFixed(2)}.` });
    }
    if (e.grossMarginPct < 0.2) out.push({ severity: 'medium', code: 'thin_margin', message: `Gross margin is ${(e.grossMarginPct * 100).toFixed(1)}%. Small changes in cost or returns can erase the profit.` });
    if (e.expectedProfitAed > 0) {
      const ordersPerDay = i.dailyBudgetAed / e.breakEvenCpaAed;
      if (ordersPerDay < 2) out.push({ severity: 'medium', code: 'budget_too_small', message: `At AED ${i.dailyBudgetAed.toFixed(2)} per day you could buy about ${ordersPerDay.toFixed(1)} orders per day even at the break-even CPA. That is too little data to judge the campaign.` });
    }
    if (e.confidence < 0.5) out.push({ severity: 'info', code: 'assumption_based', message: `Only ${(e.confidence * 100).toFixed(0)}% of the inputs behind the economics are verified. The CPA is an assumption until real results exist.` });
  }
  if (i.productStatus === 'idea' || i.productStatus === 'researching') {
    out.push({ severity: 'medium', code: 'product_not_approved', message: `The product status is "${i.productStatus}". Confirm it is ready to sell before advertising.` });
  }
  if (i.totalCapAed < i.dailyBudgetAed * i.durationDays - 0.005) {
    out.push({ severity: 'info', code: 'cap_ends_early', message: `The total cap AED ${i.totalCapAed.toFixed(2)} will be reached before the end date at the full daily budget.` });
  }
  return out;
}

export interface BudgetRecommendation { dailyAed: number; durationDays: number; totalCapAed: number; rationale: string }

/**
 * Starting point: enough daily budget to buy about three orders at the break-even CPA, rounded to AED 10, kept
 * between AED 30 and AED 500, for 14 days. Without economics it falls back to a small test budget.
 */
export function recommendBudget(e: Pick<EconomicsView, 'breakEvenCpaAed' | 'expectedProfitAed'> | null, requested?: { dailyBudgetAed?: number; durationDays?: number }): BudgetRecommendation {
  const durationDays = requested?.durationDays ?? 14;
  let daily: number;
  let rationale: string;
  if (requested?.dailyBudgetAed) {
    daily = requested.dailyBudgetAed;
    rationale = `Uses the daily budget you asked for (AED ${daily.toFixed(2)}).`;
  } else if (e && e.expectedProfitAed > 0 && e.breakEvenCpaAed > 0) {
    daily = Math.min(500, Math.max(30, Math.round((e.breakEvenCpaAed * 3) / 10) * 10));
    rationale = `About three orders per day at the break-even CPA of AED ${e.breakEvenCpaAed.toFixed(2)}, which gives a first read on results without a large commitment.`;
  } else {
    daily = 50;
    rationale = e ? 'Unit economics are not positive, so only a small test budget is suggested. Fix the economics first.' : 'No economics are available, so only a small test budget is suggested.';
  }
  return { dailyAed: daily, durationDays, totalCapAed: Math.round(daily * durationDays * 100) / 100, rationale };
}

// ---- simulated metrics -------------------------------------------------------------------------------

/** Deterministic hash to a number in [0,1): the same inputs always give the same output, so reruns are idempotent. */
export function hash01(seed: string): number {
  let h1 = 0xdeadbeef ^ 0, h2 = 0x41c6ce57 ^ 0;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  // 53 random bits (21 from h2, 32 from h1) divided by 2^53 gives a number in [0, 1).
  return ((h2 & 2097151) * 4294967296 + (h1 >>> 0)) / 9007199254740992;
}

export interface MetricsAssumptions { cpcAed: number; conversionRate: number }
export interface DailyMetrics { spendAed: number; impressions: number; clicks: number; conversions: number; revenueAed: number }

/**
 * ILLUSTRATIVE numbers only. A full day spends 80 to 100 percent of the daily budget (never more), with click cost,
 * click-through and conversion rate varying around the planning assumptions. `fractionOfDay` (0..1) scales a day that
 * is still in progress, so hourly refreshes only ever grow today's row.
 */
export function simulateDailyMetrics(i: { campaignId: string; date: string; dailyBudgetAed: number; priceAed: number; fractionOfDay?: number; assumptions: MetricsAssumptions }): DailyMetrics {
  const f = Math.min(1, Math.max(0, i.fractionOfDay ?? 1));
  const r = (k: string) => hash01(`${i.campaignId}|${i.date}|${k}`);
  const fullSpend = i.dailyBudgetAed * (0.8 + 0.2 * r('spend'));
  const cpc = i.assumptions.cpcAed * (0.8 + 0.5 * r('cpc'));
  const ctr = 0.008 + 0.008 * r('ctr');
  const cvr = i.assumptions.conversionRate * (0.6 + 0.8 * r('cvr'));
  const fullClicks = fullSpend / cpc;
  const spend = Math.round(fullSpend * f * 100) / 100;
  const clicks = Math.floor(fullClicks * f);
  const impressions = Math.floor((fullClicks / ctr) * f);
  const conversions = Math.floor(fullClicks * cvr * f);
  return { spendAed: spend, impressions, clicks, conversions, revenueAed: Math.round(conversions * i.priceAed * 100) / 100 };
}

export interface MetricsTotals extends DailyMetrics { ctr: number | null; cpcAed: number | null; cpaAed: number | null; roas: number | null }

export function summarizeMetrics(rows: DailyMetrics[]): MetricsTotals {
  const t = rows.reduce((a, r) => ({
    spendAed: a.spendAed + r.spendAed, impressions: a.impressions + r.impressions, clicks: a.clicks + r.clicks,
    conversions: a.conversions + r.conversions, revenueAed: a.revenueAed + r.revenueAed,
  }), { spendAed: 0, impressions: 0, clicks: 0, conversions: 0, revenueAed: 0 });
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    spendAed: r2(t.spendAed), impressions: t.impressions, clicks: t.clicks, conversions: t.conversions, revenueAed: r2(t.revenueAed),
    ctr: t.impressions > 0 ? r2((t.clicks / t.impressions) * 100) / 100 : null,
    cpcAed: t.clicks > 0 ? r2(t.spendAed / t.clicks) : null,
    cpaAed: t.conversions > 0 ? r2(t.spendAed / t.conversions) : null,
    roas: t.spendAed > 0 && t.conversions > 0 ? r2(t.revenueAed / t.spendAed) : null,
  };
}

/** Lifecycle rules in one place so the API, UI and tests agree. */
export const ALLOWED_TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  draft: ['pending_approval'],
  pending_approval: ['approved', 'draft'],
  approved: ['active', 'draft'],
  active: ['paused', 'completed'],
  paused: ['active', 'completed', 'draft'],
  completed: [],
};
