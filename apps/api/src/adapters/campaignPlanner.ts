import {
  analyzeClaims, evaluateCampaignRisks, recommendBudget,
  type BudgetRecommendation, type CampaignObjective, type ClaimIssue, type EconomicsView, type RiskItem,
} from '@nexa/shared';

/**
 * Campaign planning. A plan is a PROPOSAL for a person to review, edit and submit for approval. It is never published.
 *
 * Honesty rules:
 *  - The mock planner is rule-based and deterministic. It is NOT an AI language model, and says so (`isLanguageModel`).
 *  - Product names and prices come from the database record passed in. Nothing is hardcoded.
 *  - Ad copy only states what the catalogue says. Anything it cannot support is not written, and the plan lists what is
 *    missing instead of guessing.
 *  - Every generated variant is checked with the same claim analyzer used at approval time; a variant with a blocked claim
 *    is dropped, never emitted.
 */
export interface PlannerProduct {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  description: string | null;
  /** Selling price in AED including VAT from products.selling_price_aed. */
  priceAed: number;
  status: string;
}

export interface PlannerInput {
  objective: CampaignObjective;
  product: PlannerProduct;
  /** From the existing product economics (best supplier quote). Null when the product has no quote. */
  economics: EconomicsView | null;
  /** The planning assumptions behind estimatedCpa, so they can be shown. */
  assumptions: { adCostPerClickAed: number; conversionRate: number };
  request: { dailyBudgetAed?: number; durationDays?: number };
  /** Available stock when inventory tracking exists (Phase 5). Null means stock is not recorded. */
  availableStock: number | null;
}

export interface PlannedClaim { kind: 'product_name' | 'price' | 'description' | 'category'; text: string; source: string }

export interface PlannedCopy {
  name: string;
  headline: string;
  primaryText: string;
  callToAction: 'SHOP_NOW' | 'LEARN_MORE' | 'MESSAGE_US';
  /** Everything stated in the copy, with the database field it comes from. */
  claims: PlannedClaim[];
  issues: ClaimIssue[];
}

export interface PlannedAudience {
  name: string;
  ageMin: number;
  ageMax: number;
  genders: ('all' | 'female' | 'male')[];
  locations: string[];
  interests: string[];
  rationale: string;
}

export interface CampaignPlan {
  provider: string;
  label: string;
  isLanguageModel: false;
  objective: CampaignObjective;
  productId: string;
  suggestedName: string;
  copyVariants: PlannedCopy[];
  creativeBriefs: string[];
  audience: PlannedAudience;
  budget: BudgetRecommendation;
  risks: RiskItem[];
  assumptions: string[];
  missingInformation: string[];
}

export interface CampaignPlannerProvider {
  readonly name: string;
  plan(input: PlannerInput): Promise<CampaignPlan>;
}

const fmt = (n: number) => `AED ${n.toFixed(2)}`;

/** Category heuristics. These are the planner's own rules of thumb, not Meta data, and are described as such. */
const CATEGORY_RULES: { match: RegExp; interests: string[]; ageMin: number; ageMax: number; why: string }[] = [
  { match: /home office|office|desk|stationery/i, interests: ['Home office', 'Remote work', 'Home improvement'], ageMin: 25, ageMax: 54, why: 'people setting up a workspace at home' },
  { match: /lifestyle|fitness|sport|outdoor/i, interests: ['Fitness and wellness', 'Healthy living', 'Outdoor activities'], ageMin: 18, ageMax: 44, why: 'people interested in an active lifestyle' },
  { match: /wellness|health|beauty|self[- ]?care/i, interests: ['Wellness', 'Self-care', 'Gift ideas'], ageMin: 25, ageMax: 55, why: 'people interested in self-care and gifting' },
  { match: /auto|car|vehicle/i, interests: ['Cars', 'Car accessories', 'Road trips'], ageMin: 21, ageMax: 54, why: 'drivers interested in car accessories' },
  { match: /home|kitchen|organi[sz]|furniture/i, interests: ['Home organisation', 'Interior design', 'Home improvement'], ageMin: 25, ageMax: 55, why: 'people improving or organising their homes' },
];

const OBJECTIVE_CTA: Record<CampaignObjective, PlannedCopy['callToAction']> = { sales: 'SHOP_NOW', leads: 'MESSAGE_US', traffic: 'LEARN_MORE', awareness: 'LEARN_MORE' };

function firstSentence(text: string | null): string | null {
  if (!text) return null;
  const s = text.trim().split(/(?<=[.!?])\s+/)[0]!.trim();
  return s.length >= 8 && s.length <= 160 ? s : null;
}

function shortName(name: string, max = 40): { text: string; shortened: boolean } {
  if (name.length <= max) return { text: name, shortened: false };
  const cut = name.slice(0, max + 1).replace(/\s+\S*$/, '');
  return { text: cut.length >= 8 ? cut : name.slice(0, max), shortened: true };
}

export class MockCampaignPlanner implements CampaignPlannerProvider {
  readonly name = 'mock-planner-v1';

  async plan(i: PlannerInput): Promise<CampaignPlan> {
    const p = i.product;
    const priceText = fmt(p.priceAed);
    const sentence = firstSentence(p.description);
    const head = shortName(p.name);
    const cta = OBJECTIVE_CTA[i.objective];
    const claimProduct = { name: p.name, category: p.category, description: p.description, priceAed: p.priceAed };
    const nameClaim: PlannedClaim = { kind: 'product_name', text: p.name, source: 'products.name' };
    const priceClaim: PlannedClaim = { kind: 'price', text: priceText, source: 'products.selling_price_aed (incl. VAT)' };
    const descClaim = (s: string): PlannedClaim => ({ kind: 'description', text: s, source: 'products.description' });
    const catClaim = (c: string): PlannedClaim => ({ kind: 'category', text: c, source: 'products.category' });

    const draftVariants: Omit<PlannedCopy, 'issues'>[] = [
      {
        name: 'Price and product',
        headline: head.text,
        primaryText: `${p.name} for ${priceText} (VAT included).`,
        callToAction: cta,
        claims: [nameClaim, priceClaim],
      },
      p.category ? {
        name: 'Category led',
        headline: shortName(`${p.category}: ${p.name}`).text,
        primaryText: `Looking for something in ${p.category.toLowerCase()}? Meet the ${p.name}, ${priceText} including VAT.`,
        callToAction: cta,
        claims: [catClaim(p.category), nameClaim, priceClaim],
      } : {
        name: 'Meet the product',
        headline: shortName(`Meet the ${p.name}`).text,
        primaryText: `Meet the ${p.name}, ${priceText} including VAT.`,
        callToAction: cta,
        claims: [nameClaim, priceClaim],
      },
      {
        name: 'Ask us',
        headline: shortName(`Questions about the ${p.name}?`).text,
        primaryText: `Message us to find out more about the ${p.name}. Price: ${priceText} (VAT included).`,
        callToAction: i.objective === 'sales' ? 'MESSAGE_US' : cta,
        claims: [nameClaim, priceClaim],
      },
    ];

    // The catalogue description, word for word, only as its own optional variant so it can be skipped.
    if (sentence) {
      draftVariants.push({
        name: 'From the product description',
        headline: head.text,
        primaryText: `${sentence} ${p.name}: ${priceText} including VAT.`,
        callToAction: cta,
        claims: [descClaim(sentence), nameClaim, priceClaim],
      });
    }

    // Self-check with the approval-time analyzer. A variant with a blocked claim is never offered.
    const copyVariants: PlannedCopy[] = [];
    for (const v of draftVariants) {
      const analysis = analyzeClaims(`${v.headline} ${v.primaryText}`, claimProduct);
      if (analysis.ok) copyVariants.push({ ...v, issues: analysis.issues });
    }

    const rule = CATEGORY_RULES.find((r) => p.category && r.match.test(p.category)) ?? CATEGORY_RULES.find((r) => r.match.test(p.name));
    const audience: PlannedAudience = rule
      ? {
        name: `${p.category ?? p.name} shoppers (UAE)`, ageMin: rule.ageMin, ageMax: rule.ageMax, genders: ['all'],
        locations: ['Dubai', 'Abu Dhabi', 'Sharjah'], interests: rule.interests,
        rationale: `Targets ${rule.why}, ages ${rule.ageMin} to ${rule.ageMax}, in the three largest emirates. This is the planner's own rule of thumb for the "${p.category ?? p.name}" category, not Meta audience data. Gender is left open on purpose.`,
      }
      : {
        name: 'Broad UAE shoppers', ageMin: 18, ageMax: 65, genders: ['all'], locations: ['Dubai', 'Abu Dhabi', 'Sharjah'], interests: ['Online shopping'],
        rationale: 'No category rule matched this product, so the audience is broad and relies on Meta delivery optimisation to find buyers. Narrow it once real results exist.',
      };

    const budget = recommendBudget(i.economics, i.request);
    const risks = evaluateCampaignRisks({ economics: i.economics, productStatus: p.status, dailyBudgetAed: budget.dailyAed, totalCapAed: budget.totalCapAed, durationDays: budget.durationDays });
    if (i.availableStock !== null && i.availableStock <= 0) {
      risks.unshift({ severity: 'high', code: 'out_of_stock', message: 'No stock is available for this product. Advertising it would create orders you cannot fulfil.' });
    } else if (i.availableStock !== null && i.availableStock < budget.durationDays * 2) {
      risks.push({ severity: 'medium', code: 'low_stock', message: `Only ${i.availableStock} unit(s) are available, which could sell out within the campaign.` });
    }

    const missingInformation: string[] = [];
    if (!i.economics) missingInformation.push('No supplier quote for this product: landed cost, margin and break-even CPA cannot be calculated.');
    if (!p.description) missingInformation.push('The product has no description, so the copy states only its name, category and price. Add a description to support feature claims.');
    if (i.availableStock === null) missingInformation.push('Stock levels are not recorded, so the plan cannot check that you can fulfil the orders.');
    missingInformation.push('Delivery coverage and delivery times per emirate are not recorded. Confirm you can deliver to Dubai, Abu Dhabi and Sharjah before spending.');
    missingInformation.push('There is no Meta account data. Audience size, real CPC and conversion rates are unknown until the campaign runs.');

    const assumptions = [
      `Prices are the current catalogue selling prices including 5% VAT (${priceText}).`,
      `Estimated CPA uses planning assumptions of AED ${i.assumptions.adCostPerClickAed.toFixed(2)} per click and a ${(i.assumptions.conversionRate * 100).toFixed(1)}% click-to-order rate. They are not Meta data.`,
      'Break-even CPA is the expected profit per order after returns, from the existing product economics, and is the most you can pay to acquire one order.',
      `The audience interests and ages are heuristics for the product category, not measured demand.`,
      `Budget: ${budget.rationale}`,
      'Nothing is published or spent. Approval by an administrator is required before a campaign can be activated, and in demo mode activation is only simulated.',
    ];

    const briefs = [
      `Product photo of the actual ${p.name} on a clean background, using real photos from your supplier or your own. Overlay the product name and "${priceText} incl. VAT". Do not add badges, ribbons or claims that are not in the catalogue.`,
      `Short video (about 15 seconds) showing the real ${p.name}${p.category ? ` in a ${p.category.toLowerCase()} setting` : ''}. Show only what the product actually does. End on the name and "${priceText} incl. VAT".`,
    ];
    if (head.shortened) missingInformation.push(`The product name is longer than the 40-character headline limit, so the headline uses a shortened name ("${head.text}").`);

    return {
      provider: this.name,
      label: 'Rule-based planner (not an AI language model)',
      isLanguageModel: false,
      objective: i.objective,
      productId: p.id,
      suggestedName: `${shortName(p.name, 50).text} - ${i.objective} test`,
      copyVariants, creativeBriefs: briefs, audience, budget, risks, assumptions, missingInformation,
    };
  }
}
