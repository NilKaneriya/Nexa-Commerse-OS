/**
 * Deterministic product economics. All money is AED unless a field says otherwise.
 * Pure functions: no I/O, so the API, the UI and tests all share one source of truth.
 *
 * Definitions (documented in docs/ARCHITECTURE.md):
 *   productCostAed   = quoteUnitPrice * fxToAed
 *   cif              = productCostAed + intlShippingPerUnitAed
 *   duty             = cif * dutyRate
 *   landedCost       = cif + duty + clearanceHandlingPerUnitAed
 *   netRevenue       = sellingPriceInclVat / (1 + vatRate)          (UAE prices are VAT-inclusive)
 *   paymentFees      = sellingPriceInclVat * paymentFeeRate + paymentFeeFixedAed
 *   grossProfit      = netRevenue - landedCost - paymentFees - packagingAed - lastMileDeliveryAed
 *   grossMarginPct   = grossProfit / netRevenue
 *   expectedProfit   = (1 - returnRate) * grossProfit - returnRate * returnLossAed
 *                      where returnLossAed = lastMileDeliveryAed + returnShippingAed + packagingAed
 *                      (returned stock is assumed resellable; delivery and packaging are sunk)
 *   breakEvenCpa     = max(expectedProfit, 0)   -- the most you can pay to acquire one ORDER
 *   estimatedCpa     = adCostPerClick / conversionRate  (an assumption unless marked verified)
 *   netProfitPerOrder= expectedProfit - estimatedCpa
 */

export interface CostInputs {
  quoteUnitPrice: number;
  quoteCurrency: string;
  /** Multiplier converting quoteCurrency to AED. AED = 1. */
  fxToAed: number;
  intlShippingPerUnitAed: number;
  dutyRate: number;
  clearanceHandlingPerUnitAed: number;
  packagingAed: number;
  lastMileDeliveryAed: number;
  returnShippingAed: number;
  sellingPriceInclVat: number;
  vatRate: number;
  paymentFeeRate: number;
  paymentFeeFixedAed: number;
  returnRate: number;
  adCostPerClickAed: number;
  conversionRate: number;
}

export interface CostBreakdown {
  productCostAed: number;
  intlShippingAed: number;
  dutyAed: number;
  clearanceHandlingAed: number;
  landedCostAed: number;
  netRevenueAed: number;
  vatAed: number;
  paymentFeesAed: number;
  packagingAed: number;
  lastMileDeliveryAed: number;
  grossProfitAed: number;
  grossMarginPct: number;
  returnLossAed: number;
  expectedProfitAed: number;
  breakEvenCpaAed: number;
  estimatedCpaAed: number | null;
  netProfitPerOrderAed: number | null;
  /** Orders needed from a given ad budget are NOT promised; this is purely arithmetic. */
  breakEvenRoas: number | null;
}

export class CalcInputError extends Error {}

export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

function assertFinite(name: string, v: number, min = 0, max = Infinity): void {
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new CalcInputError(`${name} must be a number between ${min} and ${max}, got ${v}`);
  }
}

export function computeCostBreakdown(i: CostInputs): CostBreakdown {
  assertFinite('quoteUnitPrice', i.quoteUnitPrice);
  assertFinite('fxToAed', i.fxToAed, 0.000001);
  assertFinite('intlShippingPerUnitAed', i.intlShippingPerUnitAed);
  assertFinite('dutyRate', i.dutyRate, 0, 1);
  assertFinite('clearanceHandlingPerUnitAed', i.clearanceHandlingPerUnitAed);
  assertFinite('packagingAed', i.packagingAed);
  assertFinite('lastMileDeliveryAed', i.lastMileDeliveryAed);
  assertFinite('returnShippingAed', i.returnShippingAed);
  assertFinite('sellingPriceInclVat', i.sellingPriceInclVat, 0.01);
  assertFinite('vatRate', i.vatRate, 0, 1);
  assertFinite('paymentFeeRate', i.paymentFeeRate, 0, 1);
  assertFinite('paymentFeeFixedAed', i.paymentFeeFixedAed);
  assertFinite('returnRate', i.returnRate, 0, 1);
  assertFinite('adCostPerClickAed', i.adCostPerClickAed);
  assertFinite('conversionRate', i.conversionRate, 0, 1);

  const productCost = i.quoteUnitPrice * i.fxToAed;
  const cif = productCost + i.intlShippingPerUnitAed;
  const duty = cif * i.dutyRate;
  const landed = cif + duty + i.clearanceHandlingPerUnitAed;

  const netRevenue = i.sellingPriceInclVat / (1 + i.vatRate);
  const vat = i.sellingPriceInclVat - netRevenue;
  const paymentFees = i.sellingPriceInclVat * i.paymentFeeRate + i.paymentFeeFixedAed;
  const grossProfit = netRevenue - landed - paymentFees - i.packagingAed - i.lastMileDeliveryAed;
  const grossMarginPct = grossProfit / netRevenue;

  const returnLoss = i.lastMileDeliveryAed + i.returnShippingAed + i.packagingAed;
  const expectedProfit = (1 - i.returnRate) * grossProfit - i.returnRate * returnLoss;
  const breakEvenCpa = Math.max(expectedProfit, 0);

  const estimatedCpa = i.conversionRate > 0 ? i.adCostPerClickAed / i.conversionRate : null;
  const netProfitPerOrder = estimatedCpa === null ? null : expectedProfit - estimatedCpa;
  const breakEvenRoas = expectedProfit > 0 ? i.sellingPriceInclVat / expectedProfit : null;

  return {
    productCostAed: round2(productCost),
    intlShippingAed: round2(i.intlShippingPerUnitAed),
    dutyAed: round2(duty),
    clearanceHandlingAed: round2(i.clearanceHandlingPerUnitAed),
    landedCostAed: round2(landed),
    netRevenueAed: round2(netRevenue),
    vatAed: round2(vat),
    paymentFeesAed: round2(paymentFees),
    packagingAed: round2(i.packagingAed),
    lastMileDeliveryAed: round2(i.lastMileDeliveryAed),
    grossProfitAed: round2(grossProfit),
    grossMarginPct: round2(grossMarginPct * 100) / 100,
    returnLossAed: round2(returnLoss),
    expectedProfitAed: round2(expectedProfit),
    breakEvenCpaAed: round2(breakEvenCpa),
    estimatedCpaAed: estimatedCpa === null ? null : round2(estimatedCpa),
    netProfitPerOrderAed: netProfitPerOrder === null ? null : round2(netProfitPerOrder),
    breakEvenRoas: breakEvenRoas === null ? null : round2(breakEvenRoas),
  };
}
