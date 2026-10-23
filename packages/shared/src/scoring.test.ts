import { describe, expect, it } from 'vitest';
import { computeCostBreakdown } from './calc.js';
import { scoreProduct, type ScoringInput } from './scoring.js';

const costs = computeCostBreakdown({
  quoteUnitPrice: 5, quoteCurrency: 'USD', fxToAed: 3.6725, intlShippingPerUnitAed: 4, dutyRate: 0.05,
  clearanceHandlingPerUnitAed: 1, packagingAed: 2, lastMileDeliveryAed: 15, returnShippingAed: 15,
  sellingPriceInclVat: 149, vatRate: 0.05, paymentFeeRate: 0.03, paymentFeeFixedAed: 1, returnRate: 0.1,
  adCostPerClickAed: 1, conversionRate: 0.03,
});

const good: ScoringInput = {
  costs,
  evidence: [
    { kind: 'search_volume', label: 'a', strength: 0.8, quality: 'verified' },
    { kind: 'competitor_listing', label: 'b', strength: 0.7, quality: 'verified' },
    { kind: 'marketplace_sales', label: 'c', strength: 0.6, quality: 'estimate' },
    { kind: 'social', label: 'd', strength: 0.7, quality: 'estimate' },
  ],
  supplier: { quoteCount: 2, leadTimeDays: 10, hasVerifiedQuote: true },
  competitionLevel: 0.3,
  competitionQuality: 'estimate',
};

describe('scoreProduct', () => {
  it('factor points sum to the total and never exceed weights', () => {
    const s = scoreProduct(good);
    expect(s.factors.reduce((a, f) => a + f.points, 0)).toBeCloseTo(s.total, 1);
    for (const f of s.factors) expect(f.points).toBeLessThanOrEqual(f.weight);
    expect(s.total).toBeGreaterThan(0);
    expect(s.total).toBeLessThanOrEqual(100);
  });

  it('flags insufficient data without evidence or quotes', () => {
    const s = scoreProduct({ ...good, evidence: [], supplier: { quoteCount: 0, leadTimeDays: null, hasVerifiedQuote: false } });
    expect(s.band).toBe('insufficient_data');
  });

  it('weights verified evidence above assumptions', () => {
    const verified = scoreProduct({ ...good, evidence: good.evidence.map((e) => ({ ...e, quality: 'verified' as const })) });
    const assumed = scoreProduct({ ...good, evidence: good.evidence.map((e) => ({ ...e, quality: 'assumption' as const })) });
    expect(verified.confidence).toBeGreaterThan(assumed.confidence);
  });

  it('always carries the no-guarantee caveat and lowers confidence for assumptions', () => {
    const s = scoreProduct({ ...good, supplier: { quoteCount: 1, leadTimeDays: null, hasVerifiedQuote: false } });
    expect(s.caveats.some((c) => c.includes('does not predict'))).toBe(true);
    expect(s.caveats.some((c) => c.includes('No verified supplier quote'))).toBe(true);
    expect(s.confidence).toBeLessThan(1);
  });

  it('is deterministic', () => {
    expect(scoreProduct(good)).toEqual(scoreProduct(good));
  });
});
