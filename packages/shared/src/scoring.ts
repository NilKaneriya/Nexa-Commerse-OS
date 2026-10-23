/**
 * Explainable product scoring. The score ranks candidates for human review; it is NOT a
 * prediction and never guarantees a winning product. Every point is attributable to a factor,
 * and every input is tagged verified | estimate | assumption so confidence is visible.
 */
import type { CostBreakdown } from './calc.js';

export type DataQuality = 'verified' | 'estimate' | 'assumption';

export interface EvidenceItem {
  kind: string; // e.g. 'search_volume', 'competitor_listing', 'marketplace_sales'
  label: string;
  /** Normalised 0..1 strength of demand this item indicates. */
  strength: number;
  quality: DataQuality;
  source?: string | null;
}

export interface ScoringInput {
  costs: CostBreakdown;
  evidence: EvidenceItem[];
  supplier: { quoteCount: number; leadTimeDays: number | null; hasVerifiedQuote: boolean };
  /** 0..1 where 1 = very crowded market. Usually an assumption. */
  competitionLevel: number | null;
  competitionQuality: DataQuality;
}

export interface ScoreFactor {
  key: 'margin' | 'cpa_headroom' | 'demand' | 'supplier' | 'competition';
  label: string;
  weight: number; // points available
  points: number; // points earned
  explanation: string;
  quality: DataQuality;
}

export interface ProductScore {
  total: number; // 0..100
  confidence: number; // 0..1, share of weighted inputs backed by verified data
  band: 'strong_candidate' | 'worth_testing' | 'weak' | 'insufficient_data';
  factors: ScoreFactor[];
  caveats: string[];
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));
const QUALITY_WEIGHT: Record<DataQuality, number> = { verified: 1, estimate: 0.6, assumption: 0.3 };

function worstQuality(qs: DataQuality[]): DataQuality {
  if (qs.length === 0) return 'assumption';
  if (qs.includes('assumption')) return 'assumption';
  if (qs.includes('estimate')) return 'estimate';
  return 'verified';
}

export function scoreProduct(input: ScoringInput): ProductScore {
  const { costs, evidence, supplier } = input;
  const factors: ScoreFactor[] = [];
  const caveats: string[] = [];

  // Margin: 0 points at <=10% expected gross margin, full at >=45%.
  const marginRatio = clamp01((costs.grossMarginPct - 0.1) / 0.35);
  factors.push({
    key: 'margin',
    label: 'Gross margin',
    weight: 25,
    points: round1(25 * marginRatio),
    explanation: `Gross margin ${(costs.grossMarginPct * 100).toFixed(1)}% (0 pts at 10%, full at 45%).`,
    quality: supplier.hasVerifiedQuote ? 'estimate' : 'assumption',
  });

  // CPA headroom: how far break-even CPA exceeds the estimated CPA.
  let headroom = 0;
  let headroomText = 'No estimated CPA available, so no headroom credit.';
  if (costs.estimatedCpaAed !== null && costs.estimatedCpaAed > 0) {
    const ratio = costs.breakEvenCpaAed / costs.estimatedCpaAed; // 1 = break-even, 2 = 2x headroom
    headroom = clamp01((ratio - 1) / 1.5);
    headroomText = `Break-even CPA AED ${costs.breakEvenCpaAed.toFixed(2)} vs estimated CPA AED ${costs.estimatedCpaAed.toFixed(2)} (${ratio.toFixed(2)}x). 0 pts at 1x, full at 2.5x.`;
  }
  factors.push({
    key: 'cpa_headroom',
    label: 'Ad-cost headroom',
    weight: 25,
    points: round1(25 * headroom),
    explanation: headroomText,
    quality: 'assumption', // CPC and conversion rate are planning assumptions until ads run
  });

  // Demand: quality-weighted mean of evidence strength, damped when evidence is thin.
  let demand = 0;
  let demandText = 'No demand evidence recorded.';
  const demandQuality = worstQuality(evidence.map((e) => e.quality));
  if (evidence.length > 0) {
    const wSum = evidence.reduce((s, e) => s + QUALITY_WEIGHT[e.quality], 0);
    const mean = evidence.reduce((s, e) => s + clamp01(e.strength) * QUALITY_WEIGHT[e.quality], 0) / wSum;
    const breadth = clamp01(evidence.length / 4); // 4+ items = full breadth credit
    demand = mean * (0.5 + 0.5 * breadth);
    const verified = evidence.filter((e) => e.quality === 'verified').length;
    demandText = `${evidence.length} evidence item(s), ${verified} verified. Quality-weighted strength ${(mean * 100).toFixed(0)}%, breadth credit ${(breadth * 100).toFixed(0)}%.`;
  }
  factors.push({
    key: 'demand',
    label: 'Demand evidence',
    weight: 25,
    points: round1(25 * demand),
    explanation: demandText,
    quality: demandQuality,
  });

  // Supplier readiness.
  let sup = 0;
  const parts: string[] = [];
  if (supplier.quoteCount > 0) {
    sup += 0.4;
    parts.push(`${supplier.quoteCount} quote(s)`);
  }
  if (supplier.quoteCount > 1) {
    sup += 0.2;
    parts.push('multiple quotes to compare');
  }
  if (supplier.leadTimeDays !== null) {
    sup += supplier.leadTimeDays <= 14 ? 0.4 : supplier.leadTimeDays <= 30 ? 0.2 : 0;
    parts.push(`lead time ${supplier.leadTimeDays}d`);
  }
  factors.push({
    key: 'supplier',
    label: 'Supplier readiness',
    weight: 10,
    points: round1(10 * clamp01(sup)),
    explanation: parts.length ? parts.join(', ') + '.' : 'No supplier quote recorded.',
    quality: supplier.hasVerifiedQuote ? 'verified' : 'assumption',
  });

  // Competition: lower is better.
  const comp = input.competitionLevel === null ? 0.5 : clamp01(input.competitionLevel);
  factors.push({
    key: 'competition',
    label: 'Competition',
    weight: 15,
    points: round1(15 * (1 - comp)),
    explanation:
      input.competitionLevel === null
        ? 'Competition unknown; neutral 50% assumed.'
        : `Competition level ${(comp * 100).toFixed(0)}% (lower is better).`,
    quality: input.competitionLevel === null ? 'assumption' : input.competitionQuality,
  });

  const total = round1(factors.reduce((s, f) => s + f.points, 0));
  const weightSum = factors.reduce((s, f) => s + f.weight, 0);
  const confidence = round2(
    factors.reduce((s, f) => s + f.weight * (f.quality === 'verified' ? 1 : f.quality === 'estimate' ? 0.5 : 0), 0) /
      weightSum,
  );

  if (!supplier.hasVerifiedQuote) caveats.push('No verified supplier quote: cost figures are assumptions.');
  if (!evidence.some((e) => e.quality === 'verified')) caveats.push('No verified demand evidence.');
  if (costs.estimatedCpaAed !== null) caveats.push('CPA is derived from assumed CPC and conversion rate until real ad data exists.');
  caveats.push('Score ranks candidates for human review. It does not predict sales or guarantee success.');

  const insufficient = evidence.length === 0 || supplier.quoteCount === 0;
  const band: ProductScore['band'] = insufficient
    ? 'insufficient_data'
    : total >= 70
      ? 'strong_candidate'
      : total >= 45
        ? 'worth_testing'
        : 'weak';

  return { total, confidence, band, factors, caveats };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
