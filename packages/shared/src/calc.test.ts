import { describe, expect, it } from 'vitest';
import { CalcInputError, computeCostBreakdown, type CostInputs } from './calc.js';

const base: CostInputs = {
  quoteUnitPrice: 5,
  quoteCurrency: 'USD',
  fxToAed: 3.6725,
  intlShippingPerUnitAed: 4,
  dutyRate: 0.05,
  clearanceHandlingPerUnitAed: 1,
  packagingAed: 2,
  lastMileDeliveryAed: 15,
  returnShippingAed: 15,
  sellingPriceInclVat: 89,
  vatRate: 0.05,
  paymentFeeRate: 0.03,
  paymentFeeFixedAed: 1,
  returnRate: 0.1,
  adCostPerClickAed: 1.2,
  conversionRate: 0.02,
};

describe('computeCostBreakdown', () => {
  it('matches a hand-calculated example', () => {
    const r = computeCostBreakdown(base);
    expect(r.productCostAed).toBe(18.36);
    expect(r.dutyAed).toBe(1.12); // 5% of (18.3625 + 4)
    expect(r.landedCostAed).toBe(24.48);
    expect(r.netRevenueAed).toBe(84.76);
    expect(r.vatAed).toBe(4.24);
    expect(r.paymentFeesAed).toBe(3.67);
    expect(r.grossProfitAed).toBe(39.61);
    expect(r.grossMarginPct).toBe(0.4673);
    expect(r.returnLossAed).toBe(32);
    expect(r.expectedProfitAed).toBe(32.45);
    expect(r.breakEvenCpaAed).toBe(32.45);
    expect(r.estimatedCpaAed).toBe(60);
    expect(r.netProfitPerOrderAed).toBe(-27.55);
    expect(r.breakEvenRoas).toBe(2.74);
  });

  it('floors break-even CPA at zero when the order loses money before ads', () => {
    const r = computeCostBreakdown({ ...base, sellingPriceInclVat: 30 });
    expect(r.expectedProfitAed).toBeLessThan(0);
    expect(r.breakEvenCpaAed).toBe(0);
    expect(r.breakEvenRoas).toBeNull();
  });

  it('returns null CPA when conversion rate is zero', () => {
    const r = computeCostBreakdown({ ...base, conversionRate: 0 });
    expect(r.estimatedCpaAed).toBeNull();
    expect(r.netProfitPerOrderAed).toBeNull();
  });

  it('reduces expected profit as return rate rises', () => {
    const low = computeCostBreakdown({ ...base, returnRate: 0 });
    const high = computeCostBreakdown({ ...base, returnRate: 0.4 });
    expect(low.expectedProfitAed).toBe(low.grossProfitAed);
    expect(high.expectedProfitAed).toBeLessThan(low.expectedProfitAed);
  });

  it('rejects invalid inputs', () => {
    expect(() => computeCostBreakdown({ ...base, sellingPriceInclVat: 0 })).toThrow(CalcInputError);
    expect(() => computeCostBreakdown({ ...base, dutyRate: 1.5 })).toThrow(CalcInputError);
    expect(() => computeCostBreakdown({ ...base, quoteUnitPrice: NaN })).toThrow(CalcInputError);
  });
});
