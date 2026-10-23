/**
 * The end-to-end product workflow (discovery -> suppliers -> economics -> content -> campaign -> sales), derived ONLY from
 * real records: counts and timestamps gathered by the API. Nothing here reads the clock or knows which page was visited.
 * Pure and deterministic, so the API and the unit tests share one definition.
 */

export type StageKey = 'discovery' | 'suppliers' | 'economics' | 'content' | 'campaign' | 'sales';
export type StageState = 'not_started' | 'in_progress' | 'needs_attention' | 'awaiting_approval' | 'blocked' | 'completed';
export interface WorkflowEvidence { label: string; at: string | null }
export interface WorkflowStage { key: StageKey; title: string; state: StageState; summary: string; missing: string[]; href: string; evidence: WorkflowEvidence[]; updatedAt: string | null }
export interface NextAction { id: string; severity: 'critical' | 'warning' | 'info'; kind: string; title: string; detail: string; href: string }
export interface WorkflowResponse { generatedAt: string; scope: 'workspace' | 'product'; stages: WorkflowStage[]; nextActions: NextAction[]; notes: string[] }

export interface IntegrationInfo {
  provider: string; label: string; purpose: string;
  mode: 'mock' | 'live' | 'disabled';
  status: 'connected' | 'demo' | 'not_configured' | 'error';
  connected: boolean; demo: boolean;
  requiredPermissions: string[]; missingCredentials: string[];
  requiredCredentials: { env: string; what: string }[];
  capabilities: string[];
  lastSuccessAt: string | null; lastError: string | null; lastErrorAt: string | null;
  retry: string | null; instructions: string;
  canTest: boolean; liveEnabledInThisBuild: boolean;
}

export interface QuoteComparisonRow {
  id: string; productId: string; productName: string; productSku: string; productPriceAed: number;
  supplierId: string; supplierName: string;
  quality: 'verified' | 'estimate' | 'assumption';
  unitPrice: number; currency: string; fxToAed: number; moq: number; leadTimeDays: number | null;
  intlShippingPerUnitAed: number; shippingEntered: boolean; dutyRate: number; clearanceHandlingPerUnitAed: number;
  landedCostAed: number; marginAed: number; marginPct: number; breakEvenCpaAed: number;
  verification: 'verified' | 'unverified';
  basis: string; quotedAt: string; notes: string | null;
}

// ---- stage computation --------------------------------------------------------------------------------------------------------

export interface WorkflowInput {
  scope: 'workspace' | 'product';
  /** Set for product scope. Used for the economics link. */
  productId?: string | null;
  /** Non-archived, non-rejected products in scope. */
  products: number;
  evidenceCount: number;
  productsWithEvidence: number;
  latestEvidenceAt: string | null;
  quoteCount: number;
  verifiedQuoteCount: number;
  quotesWithShipping: number;
  latestQuoteAt: string | null;
  /** Products that have a quote with shipping entered. */
  productsWithShippingQuote: number;
  /** Products with a shipping quote AND a saved score snapshot. */
  productsEconomicsReady: number;
  scoreCount: number;
  latestScoreAt: string | null;
  /** Non-archived creatives on non-completed campaigns. */
  creativeCount: number;
  latestCreativeAt: string | null;
  campaigns: { draft: number; pending_approval: number; approved: number; active: number; paused: number; completed: number };
  latestCampaignAt: string | null;
  /** Mode of the workspace's meta_ads integration ('mock' when no row). */
  metaMode: string;
  /** Orders: status not draft/cancelled, source manual, customer name without "(demo)". */
  realOrders: number;
  demoOrders: number;
  deliveredRealOrders: number;
  latestRealOrderAt: string | null;
}

export const STAGE_TITLES: Record<StageKey, string> = {
  discovery: 'Product Discovery',
  suppliers: 'Supplier Validation',
  economics: 'Product Economics',
  content: 'SEO & Social Preparation',
  campaign: 'Campaign Approval and Launch',
  sales: 'Sales Measurement and Optimization',
};

export const CONTENT_MISSING = 'SEO keyword data and a social calendar are not connected in this version';
export const CAMPAIGN_SIMULATED_MISSING = 'Campaign is simulated: Meta Ads is not connected, nothing is published or spent';
export const SALES_ATTRIBUTION_MISSING = 'Sales are recorded, but no store conversion tracking exists, so orders cannot be attributed to a campaign';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const latest = (...ts: (string | null | undefined)[]): string | null => {
  let best: string | null = null;
  for (const t of ts) if (t && (best === null || Date.parse(t) > Date.parse(best))) best = t;
  return best;
};
const ev = (label: string, at: string | null): WorkflowEvidence => ({ label, at });

export function computeWorkflow(i: WorkflowInput): WorkflowStage[] {
  const stages: WorkflowStage[] = [];
  const hasProducts = i.products > 0;

  // 1. discovery
  {
    let state: StageState; let summary: string; const missing: string[] = [];
    if (!hasProducts) { state = 'not_started'; summary = 'Add or import your first product'; }
    else if (i.productsWithEvidence === 0) {
      state = 'needs_attention'; summary = 'Record demand or competition evidence for your products';
      missing.push('No demand or competition evidence recorded');
    } else { state = 'completed'; summary = `${plural(i.productsWithEvidence, 'product')} with evidence recorded`; }
    stages.push({
      key: 'discovery', title: STAGE_TITLES.discovery, state, summary, missing, href: '/products',
      evidence: [
        ev(plural(i.products, 'active product'), null),
        ...(i.evidenceCount > 0 ? [ev(plural(i.evidenceCount, 'evidence entry', 'evidence entries'), i.latestEvidenceAt)] : []),
      ],
      updatedAt: i.latestEvidenceAt,
    });
  }

  // 2. suppliers
  {
    let state: StageState; let summary: string; const missing: string[] = [];
    if (i.quoteCount === 0) {
      if (hasProducts) { state = 'not_started'; summary = 'Add a supplier quote to a product'; }
      else { state = 'blocked'; summary = 'Add a product first, then request supplier quotes'; missing.push('Needs at least one product first'); }
    } else if (i.verifiedQuoteCount === 0) {
      state = 'in_progress'; summary = 'Mark a quote as verified once the supplier has confirmed it in writing';
      missing.push('No quote is marked verified; a listing alone is not verification');
    } else { state = 'completed'; summary = `${plural(i.verifiedQuoteCount, 'verified quote')} on record`; }
    stages.push({
      key: 'suppliers', title: STAGE_TITLES.suppliers, state, summary, missing, href: '/suppliers',
      evidence: i.quoteCount > 0 ? [ev(plural(i.quoteCount, 'supplier quote'), i.latestQuoteAt), ev(`${i.verifiedQuoteCount} verified`, null)] : [],
      updatedAt: i.latestQuoteAt,
    });
  }

  // 3. economics
  {
    let state: StageState; let summary: string; const missing: string[] = [];
    if (i.quoteCount === 0) { state = 'blocked'; summary = 'Add a supplier quote to calculate landed cost and margin'; missing.push('Needs a supplier quote'); }
    else if (i.quotesWithShipping === 0) {
      state = 'needs_attention'; summary = 'Enter the international shipping cost on a quote';
      missing.push('Shipping cost not entered: profitability is not fully validated');
    } else if (i.productsEconomicsReady > 0) { state = 'completed'; summary = `${plural(i.productsEconomicsReady, 'product')} with costed quote and saved score`; }
    else { state = 'in_progress'; summary = 'Save a score snapshot for a product with a costed quote'; missing.push('Save a score snapshot'); }
    stages.push({
      key: 'economics', title: STAGE_TITLES.economics, state, summary, missing,
      href: i.scope === 'product' && i.productId ? `/products/${i.productId}` : '/products',
      evidence: [
        ...(i.quoteCount > 0 ? [ev(`${i.quotesWithShipping} of ${plural(i.quoteCount, 'quote')} with shipping entered`, i.latestQuoteAt)] : []),
        ...(i.scoreCount > 0 ? [ev(plural(i.scoreCount, 'saved score snapshot'), i.latestScoreAt)] : []),
      ],
      updatedAt: latest(i.latestQuoteAt, i.latestScoreAt),
    });
  }

  // 4. content: no SEO or social data source exists, so this can never be completed
  {
    const has = i.creativeCount > 0;
    stages.push({
      key: 'content', title: STAGE_TITLES.content, state: has ? 'in_progress' : 'not_started',
      summary: has ? `${plural(i.creativeCount, 'ad creative')} drafted. SEO keywords and a social calendar are not available yet`
        : 'Ad copy is prepared in a campaign plan. SEO keywords and a social calendar are not available yet',
      missing: [CONTENT_MISSING], href: '/marketing/content',
      evidence: has ? [ev(plural(i.creativeCount, 'ad creative'), i.latestCreativeAt)] : [],
      updatedAt: i.latestCreativeAt,
    });
  }

  // 5. campaign
  {
    const c = i.campaigns;
    const total = c.draft + c.pending_approval + c.approved + c.active + c.paused + c.completed;
    const live = i.metaMode === 'live';
    let state: StageState; let summary: string; const missing: string[] = [];
    if (c.pending_approval > 0) { state = 'awaiting_approval'; summary = `${plural(c.pending_approval, 'campaign')} waiting for a human decision`; }
    else if (c.active + c.paused > 0) {
      if (!live) { state = 'needs_attention'; summary = 'Campaign runs in demo mode: connect Meta Ads to publish for real'; missing.push(CAMPAIGN_SIMULATED_MISSING); }
      else if (c.active > 0) { state = 'completed'; summary = `${plural(c.active, 'campaign')} active`; }
      else { state = 'in_progress'; summary = 'Campaigns are paused. Resume one to continue'; }
    } else if (total > 0) { state = 'in_progress'; summary = 'Submit a draft campaign for approval, or activate an approved one'; }
    else { state = 'not_started'; summary = 'Plan a campaign. Real publishing needs Meta credentials and is not enabled in this version'; }
    stages.push({
      key: 'campaign', title: STAGE_TITLES.campaign, state, summary, missing, href: '/campaigns',
      evidence: total > 0 ? [ev(
        [['draft', c.draft], ['pending approval', c.pending_approval], ['approved', c.approved], ['active', c.active], ['paused', c.paused], ['completed', c.completed]]
          .filter(([, n]) => (n as number) > 0).map(([l, n]) => `${n} ${l}`).join(', '), i.latestCampaignAt)] : [],
      updatedAt: i.latestCampaignAt,
    });
  }

  // 6. sales: never completed, there is no attribution
  {
    let state: StageState; let summary: string; const missing: string[] = [];
    const evidence: WorkflowEvidence[] = [];
    if (i.realOrders === 0) { state = 'not_started'; summary = 'Record your first real order'; }
    else {
      state = i.deliveredRealOrders > 0 ? 'in_progress' : 'needs_attention';
      summary = i.deliveredRealOrders > 0 ? `${plural(i.realOrders, 'real order')} recorded, ${i.deliveredRealOrders} delivered` : `${plural(i.realOrders, 'real order')} recorded, none delivered yet`;
      missing.push(SALES_ATTRIBUTION_MISSING);
      evidence.push(ev(plural(i.realOrders, 'real order'), i.latestRealOrderAt));
    }
    if (i.demoOrders > 0) evidence.push(ev(`${i.demoOrders} demo/test ${i.demoOrders === 1 ? 'order exists' : 'orders exist'} and ${i.demoOrders === 1 ? 'is' : 'are'} excluded`, null));
    stages.push({ key: 'sales', title: STAGE_TITLES.sales, state, summary, missing, href: '/sales/report', evidence, updatedAt: i.latestRealOrderAt });
  }
  return stages;
}

// ---- next actions ----------------------------------------------------------------------------------------------------------

export interface NextActionInput {
  stages: WorkflowStage[];
  /** For product scope: links to this product instead of the list. */
  productId?: string | null;
  campaignsPendingApproval: number;
  failedRuns7d: number;
  outOfStock: number;
  lowStock: number;
  delayedShipments: number;
  deliveryExceptions: number;
  ordersAwaitingAction: number;
  returnsAwaitingDecision: number;
  overdueComplaints: number;
  conversationsNeedingPerson: number;
  overdueFollowUps: number;
  productsWithoutQuote: number;
  productsWithoutEvidence: number;
}

export const MAX_NEXT_ACTIONS = 8;
const RANK = { critical: 0, warning: 1, info: 2 } as const;

export function buildNextActions(i: NextActionInput): NextAction[] {
  const out: NextAction[] = [];
  const add = (id: string, severity: NextAction['severity'], kind: string, title: string, detail: string, href: string) => { out.push({ id, severity, kind, title, detail, href }); };
  const productHref = i.productId ? `/products/${i.productId}` : '/products';

  if (i.campaignsPendingApproval > 0) add('campaigns-pending-approval', 'warning', 'campaign_approval', `${plural(i.campaignsPendingApproval, 'campaign')} waiting for approval`, 'A person must approve before anything can be activated.', '/campaigns?status=pending_approval');
  if (i.failedRuns7d > 0) add('failed-workflow-runs', 'critical', 'workflow_failed', `${plural(i.failedRuns7d, 'automation run')} failed in the last 7 days`, 'Open Automation to see the error and retry.', '/automation');
  if (i.outOfStock > 0) add('out-of-stock', 'warning', 'out_of_stock', `${plural(i.outOfStock, 'product')} out of stock`, 'Restock to avoid missed orders.', '/inventory?low=1');
  else if (i.lowStock > 0) add('low-stock', 'warning', 'low_stock', `${plural(i.lowStock, 'product')} low on stock`, 'Restock before it runs out.', '/inventory?low=1');
  if (i.deliveryExceptions > 0) add('delivery-exceptions', 'critical', 'delivery_exception', `${plural(i.deliveryExceptions, 'shipment')} with a delivery exception`, 'Resolve the exception with the customer or carrier.', '/fulfilment');
  if (i.delayedShipments > 0) add('delayed-shipments', 'warning', 'delayed_shipment', `${plural(i.delayedShipments, 'shipment')} delayed`, 'In transit longer than expected.', '/fulfilment');
  if (i.ordersAwaitingAction > 0) add('orders-awaiting-action', 'warning', 'order_waiting', `${plural(i.ordersAwaitingAction, 'order')} waiting for action`, 'Move them forward or cancel them.', '/orders');
  if (i.overdueComplaints > 0) add('overdue-complaints', 'warning', 'complaint_overdue', `${plural(i.overdueComplaints, 'complaint')} overdue`, 'Open for longer than the response threshold.', '/returns');
  if (i.returnsAwaitingDecision > 0) add('returns-awaiting-decision', 'info', 'return_pending', `${plural(i.returnsAwaitingDecision, 'return')} awaiting a decision`, 'Approve or reject the return request.', '/returns');
  if (i.conversationsNeedingPerson > 0) add('conversations-need-person', 'warning', 'conversation_needs_human', `${plural(i.conversationsNeedingPerson, 'conversation')} need a person`, 'A customer is waiting for a human reply.', '/inbox');
  if (i.overdueFollowUps > 0) add('overdue-follow-ups', 'warning', 'follow_up_overdue', `${plural(i.overdueFollowUps, 'follow-up')} overdue`, 'Contact the lead or reschedule the task.', '/follow-ups');
  if (i.productsWithoutQuote > 0) add('products-without-quote', 'warning', 'missing_quote', `${plural(i.productsWithoutQuote, 'product')} without a supplier quote`, 'Add a quote to calculate landed cost and margin.', productHref);
  if (i.productsWithoutEvidence > 0) add('products-without-evidence', 'info', 'missing_evidence', `${plural(i.productsWithoutEvidence, 'product')} without demand evidence`, 'Record demand or competition evidence.', productHref);
  const next = i.stages.find((s) => s.state !== 'completed');
  if (next) add(`continue-${next.key}`, 'info', 'continue_workflow', `Continue: ${next.title}`, next.summary, next.href);

  // Array.prototype.sort is stable, so the order above is kept within a severity.
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity]).slice(0, MAX_NEXT_ACTIONS);
}
