import { describe, expect, it } from 'vitest';
import {
  ALLOWED_TRANSITIONS, analyzeClaims, campaignInput, evaluateCampaignRisks, hash01, recommendBudget, simulateDailyMetrics, summarizeMetrics,
  type ClaimProduct, type EconomicsView,
} from './marketing.js';

const product: ClaimProduct = { name: 'Rechargeable LED Desk Lamp', category: 'Home office', description: null, priceAed: 79 };
const codes = (text: string, p = product) => analyzeClaims(text, p).issues.map((i) => i.code);

describe('analyzeClaims', () => {
  it('accepts plain copy and the exact catalogue price', () => {
    expect(analyzeClaims('Light up your desk with the Rechargeable LED Desk Lamp for AED 79.00 (VAT included).', product)).toEqual({ ok: true, issues: [] });
    expect(analyzeClaims('Only AED 79 incl. VAT', product).ok).toBe(true);
    expect(analyzeClaims('79 AED', product).ok).toBe(true);
  });

  it('blocks any price that is not the current catalogue price, in any spelling', () => {
    for (const t of ['Now AED 59', 'Dhs 49.99 only', '60 dirhams', 'AED 79.50']) expect(codes(t), t).toContain('ungrounded_price');
    expect(analyzeClaims('AED 79.00 and AED 70', product).issues).toHaveLength(1);
  });

  it('blocks foreign-currency amounts', () => {
    for (const t of ['Only $21', 'EUR 20', '25 USD']) expect(codes(t), t).toContain('foreign_currency');
  });

  it('blocks claims the catalogue cannot support', () => {
    const cases: [string, string][] = [
      ['Get 20% off today', 'discount_claim'], ['Huge sale on desk lamps', 'discount_claim'], ['The cheapest lamp in Dubai', 'discount_claim'], ['Best price guaranteed', 'discount_claim'],
      ['Free delivery across the UAE', 'free_delivery'], ['Same-day delivery', 'free_delivery'],
      ['Comes with a 2 year warranty', 'guarantee'], ['Money-back promise', 'guarantee'], ['100% satisfaction', 'guarantee'],
      ['The best lamp you can buy', 'superlative'], ['#1 desk lamp', 'superlative'],
      ['Limited stock, hurry!', 'scarcity'], ['Always in stock', 'scarcity'],
      ['Relieves pain and heals eyes', 'health_claim'], ['Clinically tested light', 'health_claim'],
      ['Certified quality', 'certification'], ['Genuine product', 'certification'],
    ];
    for (const [text, code] of cases) expect(codes(text), text).toContain(code);
  });

  it('is case-insensitive and reports each problem once', () => {
    expect(codes('FREE DELIVERY and free delivery')).toEqual(['free_delivery']);
    expect(analyzeClaims('BEST lamp', product).ok).toBe(false);
  });

  it('treats text from the catalogue entry as supported', () => {
    const withTerms: ClaimProduct = { ...product, description: 'Includes a 1 year warranty. Waterproof base.' };
    expect(analyzeClaims('Backed by a 1 year warranty', withTerms)).toEqual({ ok: true, issues: [] });
    expect(analyzeClaims('Backed by a 1 year warranty', product).ok).toBe(false);
    expect(analyzeClaims('Waterproof base', withTerms).issues).toEqual([]);
  });

  it('only warns (does not block) about feature words missing from the catalogue', () => {
    const r = analyzeClaims('A durable, portable lamp', product);
    expect(r.ok).toBe(true);
    expect(r.issues.map((i) => i.match).sort()).toEqual(['durable', 'portable']);
    expect(r.issues.every((i) => i.severity === 'warn')).toBe(true);
    expect(analyzeClaims('A rechargeable lamp', product).issues).toEqual([]); // "rechargeable" is in the product name
  });
});

const econ = (over: Partial<EconomicsView> = {}): EconomicsView => ({ breakEvenCpaAed: 40, estimatedCpaAed: 30, grossMarginPct: 0.4, expectedProfitAed: 40, confidence: 0.6, ...over });
const base = { productStatus: 'approved', dailyBudgetAed: 200, totalCapAed: 2800, durationDays: 14 };
const riskCodes = (economics: EconomicsView | null, over: Record<string, unknown> = {}) => evaluateCampaignRisks({ ...base, economics, ...over }).map((r) => r.code);

describe('evaluateCampaignRisks', () => {
  it('has no warnings for healthy economics', () => {
    expect(riskCodes(econ())).toEqual([]);
  });
  it('flags unknown profitability when there is no quote', () => {
    const r = evaluateCampaignRisks({ ...base, economics: null });
    expect(r[0]).toMatchObject({ severity: 'high', code: 'unknown_profitability' });
  });
  it('flags negative unit economics, high severity', () => {
    const r = evaluateCampaignRisks({ ...base, economics: econ({ expectedProfitAed: -3 }) });
    expect(r.find((x) => x.code === 'negative_unit_economics')).toMatchObject({ severity: 'high' });
  });
  it('flags CPA above break-even with the loss per order', () => {
    const r = evaluateCampaignRisks({ ...base, economics: econ({ estimatedCpaAed: 55 }) });
    expect(r.find((x) => x.code === 'cpa_above_breakeven')!.message).toContain('loses AED 15.00');
  });
  it('flags thin margin, tiny budgets, low confidence, unapproved products and a cap that ends early', () => {
    expect(riskCodes(econ({ grossMarginPct: 0.12 }))).toContain('thin_margin');
    expect(riskCodes(econ(), { dailyBudgetAed: 50, totalCapAed: 700 })).toContain('budget_too_small');
    expect(riskCodes(econ({ confidence: 0.2 }))).toContain('assumption_based');
    expect(riskCodes(econ(), { productStatus: 'researching' })).toContain('product_not_approved');
    expect(riskCodes(econ(), { totalCapAed: 1000 })).toContain('cap_ends_early');
  });
});

describe('recommendBudget', () => {
  it('aims for about three break-even orders per day, rounded and bounded', () => {
    expect(recommendBudget({ breakEvenCpaAed: 40, expectedProfitAed: 40 })).toMatchObject({ dailyAed: 120, durationDays: 14, totalCapAed: 1680 });
    expect(recommendBudget({ breakEvenCpaAed: 2, expectedProfitAed: 2 }).dailyAed).toBe(30);
    expect(recommendBudget({ breakEvenCpaAed: 900, expectedProfitAed: 900 }).dailyAed).toBe(500);
  });
  it('falls back to a small test budget without positive economics', () => {
    expect(recommendBudget(null).dailyAed).toBe(50);
    expect(recommendBudget({ breakEvenCpaAed: 0, expectedProfitAed: -5 }).rationale).toContain('not positive');
  });
  it('respects a requested budget and duration', () => {
    expect(recommendBudget(null, { dailyBudgetAed: 80, durationDays: 7 })).toMatchObject({ dailyAed: 80, durationDays: 7, totalCapAed: 560 });
  });
});

describe('simulated metrics', () => {
  const input = { campaignId: 'c1', date: '2026-10-22', dailyBudgetAed: 100, priceAed: 79, assumptions: { cpcAed: 1, conversionRate: 0.03 } };

  it('hash01 is deterministic and in range', () => {
    expect(hash01('a')).toBe(hash01('a'));
    expect(hash01('a')).not.toBe(hash01('b'));
    for (const s of ['x', 'campaign|2026-01-01|spend', '']) { const v = hash01(s); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThan(1); }
  });

  it('is deterministic, never spends more than the daily budget, and is internally consistent', () => {
    const a = simulateDailyMetrics(input);
    expect(simulateDailyMetrics(input)).toEqual(a);
    expect(a.spendAed).toBeLessThanOrEqual(100);
    expect(a.spendAed).toBeGreaterThanOrEqual(80);
    expect(a.impressions).toBeGreaterThan(a.clicks);
    expect(a.clicks).toBeGreaterThan(a.conversions);
    expect(a.revenueAed).toBeCloseTo(a.conversions * 79, 2);
    for (let d = 1; d <= 28; d++) expect(simulateDailyMetrics({ ...input, date: `2026-10-${String(d).padStart(2, '0')}` }).spendAed).toBeLessThanOrEqual(100);
  });

  it('only ever grows through a day, so hourly refreshes are safe to repeat', () => {
    let prev = simulateDailyMetrics({ ...input, fractionOfDay: 0 });
    expect(prev).toEqual({ spendAed: 0, impressions: 0, clicks: 0, conversions: 0, revenueAed: 0 });
    for (let h = 1; h <= 24; h++) {
      const cur = simulateDailyMetrics({ ...input, fractionOfDay: h / 24 });
      for (const k of ['spendAed', 'impressions', 'clicks', 'conversions', 'revenueAed'] as const) expect(cur[k], `${k} at hour ${h}`).toBeGreaterThanOrEqual(prev[k]);
      prev = cur;
    }
    expect(prev).toEqual(simulateDailyMetrics(input));
  });

  it('differs between campaigns and days', () => {
    expect(simulateDailyMetrics(input)).not.toEqual(simulateDailyMetrics({ ...input, campaignId: 'c2' }));
    expect(simulateDailyMetrics(input)).not.toEqual(simulateDailyMetrics({ ...input, date: '2026-10-23' }));
  });
});

describe('summarizeMetrics', () => {
  it('derives CTR, CPC, CPA and ROAS only where the data exists', () => {
    const t = summarizeMetrics([
      { spendAed: 100, impressions: 10000, clicks: 100, conversions: 4, revenueAed: 316 },
      { spendAed: 50, impressions: 5000, clicks: 50, conversions: 1, revenueAed: 79 },
    ]);
    expect(t).toMatchObject({ spendAed: 150, impressions: 15000, clicks: 150, conversions: 5, revenueAed: 395, ctr: 0.01, cpcAed: 1, cpaAed: 30, roas: 2.63 });
    const empty = summarizeMetrics([]);
    expect(empty).toMatchObject({ spendAed: 0, ctr: null, cpcAed: null, cpaAed: null, roas: null });
    expect(summarizeMetrics([{ spendAed: 20, impressions: 100, clicks: 5, conversions: 0, revenueAed: 0 }])).toMatchObject({ cpaAed: null, roas: null, cpcAed: 4 });
  });
});

describe('campaign input and lifecycle', () => {
  const ok = { name: 'Test', objective: 'sales', productId: '3f0c9b52-5a52-4a5e-9a53-0a2f5d0a5d11', dailyBudgetAed: 100, totalBudgetCapAed: 1000, startDate: '2026-11-01', endDate: '2026-11-14' };
  it('validates dates and that the daily budget fits inside the cap', () => {
    expect(campaignInput.safeParse(ok).success).toBe(true);
    expect(campaignInput.safeParse({ ...ok, endDate: '2026-10-01' }).success).toBe(false);
    expect(campaignInput.safeParse({ ...ok, dailyBudgetAed: 2000 }).success).toBe(false);
    expect(campaignInput.safeParse({ ...ok, dailyBudgetAed: -1 }).success).toBe(false);
    expect(campaignInput.safeParse({ ...ok, startDate: '2026-02-31' }).success).toBe(false);
  });
  it('the lifecycle only moves forward through approval, and completed is final', () => {
    expect(ALLOWED_TRANSITIONS.draft).toEqual(['pending_approval']);
    expect(ALLOWED_TRANSITIONS.completed).toEqual([]);
    expect(ALLOWED_TRANSITIONS.draft).not.toContain('active');
    expect(ALLOWED_TRANSITIONS.pending_approval).not.toContain('active');
  });
});
