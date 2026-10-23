import { describe, expect, it } from 'vitest';
import { buildNextActions, computeWorkflow, type NextActionInput, type StageKey, type WorkflowInput } from './workflow.js';

const T1 = '2026-10-01T08:00:00.000Z';
const T2 = '2026-10-05T08:00:00.000Z';
const T3 = '2026-10-09T08:00:00.000Z';

const empty = (): WorkflowInput => ({
  scope: 'workspace', productId: null, products: 0, evidenceCount: 0, productsWithEvidence: 0, latestEvidenceAt: null,
  quoteCount: 0, verifiedQuoteCount: 0, quotesWithShipping: 0, latestQuoteAt: null, productsWithShippingQuote: 0, productsEconomicsReady: 0,
  scoreCount: 0, latestScoreAt: null, creativeCount: 0, latestCreativeAt: null,
  campaigns: { draft: 0, pending_approval: 0, approved: 0, active: 0, paused: 0, completed: 0 }, latestCampaignAt: null, metaMode: 'mock',
  realOrders: 0, demoOrders: 0, deliveredRealOrders: 0, latestRealOrderAt: null,
});
const stage = (i: WorkflowInput, key: StageKey) => computeWorkflow(i).find((s) => s.key === key)!;

describe('computeWorkflow', () => {
  it('returns the six stages in order with exact titles and hrefs', () => {
    const s = computeWorkflow(empty());
    expect(s.map((x) => x.title)).toEqual(['Product Discovery', 'Supplier Validation', 'Product Economics', 'SEO & Social Preparation', 'Campaign Approval and Launch', 'Sales Measurement and Optimization']);
    expect(s.map((x) => x.href)).toEqual(['/products', '/suppliers', '/products', '/marketing/content', '/campaigns', '/sales/report']);
    expect(computeWorkflow({ ...empty(), scope: 'product', productId: 'abc' })[2]!.href).toBe('/products/abc');
  });

  it('is deterministic', () => {
    const i = { ...empty(), products: 2, quoteCount: 1 };
    expect(computeWorkflow(i)).toEqual(computeWorkflow(i));
  });

  describe('discovery', () => {
    it('not started with no products', () => {
      expect(stage(empty(), 'discovery')).toMatchObject({ state: 'not_started', summary: 'Add or import your first product' });
    });
    it('needs attention with products but no evidence', () => {
      expect(stage({ ...empty(), products: 3 }, 'discovery')).toMatchObject({ state: 'needs_attention', missing: ['No demand or competition evidence recorded'] });
    });
    it('completed with evidence, carrying the latest timestamp', () => {
      const s = stage({ ...empty(), products: 3, evidenceCount: 4, productsWithEvidence: 2, latestEvidenceAt: T2 }, 'discovery');
      expect(s.state).toBe('completed');
      expect(s.updatedAt).toBe(T2);
      expect(s.evidence.some((e) => e.at === T2)).toBe(true);
    });
  });

  describe('suppliers', () => {
    it('not started when products exist but no quotes', () => {
      expect(stage({ ...empty(), products: 1 }, 'suppliers').state).toBe('not_started');
    });
    it('blocked when there are no products', () => {
      expect(stage(empty(), 'suppliers')).toMatchObject({ state: 'blocked', missing: ['Needs at least one product first'] });
    });
    it('in progress when quotes exist but none verified', () => {
      const s = stage({ ...empty(), products: 1, quoteCount: 2, latestQuoteAt: T1 }, 'suppliers');
      expect(s.state).toBe('in_progress');
      expect(s.missing).toEqual(['No quote is marked verified; a listing alone is not verification']);
    });
    it('completed only with a verified quote', () => {
      expect(stage({ ...empty(), products: 1, quoteCount: 2, verifiedQuoteCount: 1 }, 'suppliers').state).toBe('completed');
    });
  });

  describe('economics', () => {
    it('blocked with no quote', () => {
      expect(stage({ ...empty(), products: 1 }, 'economics')).toMatchObject({ state: 'blocked', missing: ['Needs a supplier quote'] });
    });
    it('needs attention when every quote has zero shipping', () => {
      const s = stage({ ...empty(), products: 1, quoteCount: 2, verifiedQuoteCount: 2 }, 'economics');
      expect(s).toMatchObject({ state: 'needs_attention', missing: ['Shipping cost not entered: profitability is not fully validated'] });
    });
    it('in progress with shipping but no score', () => {
      const s = stage({ ...empty(), products: 1, quoteCount: 1, quotesWithShipping: 1, productsWithShippingQuote: 1 }, 'economics');
      expect(s).toMatchObject({ state: 'in_progress', missing: ['Save a score snapshot'] });
    });
    it('completed with shipping and a score for the same product', () => {
      const s = stage({ ...empty(), products: 1, quoteCount: 1, quotesWithShipping: 1, productsWithShippingQuote: 1, productsEconomicsReady: 1, scoreCount: 1, latestScoreAt: T3, latestQuoteAt: T1 }, 'economics');
      expect(s.state).toBe('completed');
      expect(s.updatedAt).toBe(T3);
    });
    it('a score on a different product does not complete it', () => {
      expect(stage({ ...empty(), products: 2, quoteCount: 1, quotesWithShipping: 1, productsWithShippingQuote: 1, productsEconomicsReady: 0, scoreCount: 1 }, 'economics').state).toBe('in_progress');
    });
  });

  describe('content (SEO & social)', () => {
    it('is not started without creatives and always carries the not-connected note', () => {
      const s = stage(empty(), 'content');
      expect(s.state).toBe('not_started');
      expect(s.missing).toEqual(['SEO keyword data and a social calendar are not connected in this version']);
      expect(s.summary).toContain('campaign plan');
    });
    it('is in progress with creatives and can never be completed', () => {
      const s = stage({ ...empty(), creativeCount: 3, latestCreativeAt: T2 }, 'content');
      expect(s.state).toBe('in_progress');
      expect(s.missing).toHaveLength(1);
      const everything: WorkflowInput = { ...empty(), products: 9, quoteCount: 9, verifiedQuoteCount: 9, creativeCount: 99, metaMode: 'live', campaigns: { draft: 0, pending_approval: 0, approved: 0, active: 5, paused: 0, completed: 0 } };
      expect(stage(everything, 'content').state).not.toBe('completed');
    });
  });

  describe('campaign', () => {
    const withC = (c: Partial<WorkflowInput['campaigns']>, metaMode = 'mock') => ({ ...empty(), metaMode, campaigns: { ...empty().campaigns, ...c } });
    it('not started with no campaigns and mentions Meta credentials', () => {
      const s = stage(empty(), 'campaign');
      expect(s.state).toBe('not_started');
      expect(s.summary).toContain('Meta credentials');
    });
    it('awaiting approval wins over everything', () => {
      expect(stage(withC({ pending_approval: 1, active: 2 }), 'campaign').state).toBe('awaiting_approval');
    });
    it('active or paused in demo mode needs attention with the simulated caveat', () => {
      for (const c of [{ active: 1 }, { paused: 1 }]) {
        const s = stage(withC(c), 'campaign');
        expect(s.state).toBe('needs_attention');
        expect(s.missing).toEqual(['Campaign is simulated: Meta Ads is not connected, nothing is published or spent']);
      }
    });
    it('drafts and approved campaigns are in progress', () => {
      expect(stage(withC({ draft: 1 }), 'campaign').state).toBe('in_progress');
      expect(stage(withC({ approved: 1 }), 'campaign').state).toBe('in_progress');
    });
    it('completed only when active AND meta is live', () => {
      expect(stage(withC({ active: 1 }, 'live'), 'campaign').state).toBe('completed');
      expect(stage(withC({ paused: 1 }, 'live'), 'campaign').state).toBe('in_progress');
      expect(stage(withC({ active: 1 }, 'disabled'), 'campaign').state).not.toBe('completed');
    });
  });

  describe('sales', () => {
    it('not started with no real orders', () => {
      expect(stage(empty(), 'sales').state).toBe('not_started');
    });
    it('notes excluded demo orders as evidence while staying not started', () => {
      const s = stage({ ...empty(), demoOrders: 3 }, 'sales');
      expect(s.state).toBe('not_started');
      expect(s.evidence.map((e) => e.label)).toEqual(['3 demo/test orders exist and are excluded']);
    });
    it('needs attention with real orders none delivered', () => {
      const s = stage({ ...empty(), realOrders: 2, latestRealOrderAt: T3 }, 'sales');
      expect(s.state).toBe('needs_attention');
      expect(s.missing).toEqual(['Sales are recorded, but no store conversion tracking exists, so orders cannot be attributed to a campaign']);
      expect(s.updatedAt).toBe(T3);
    });
    it('in progress once a real order is delivered, never completed', () => {
      const s = stage({ ...empty(), realOrders: 5, deliveredRealOrders: 5 }, 'sales');
      expect(s.state).toBe('in_progress');
      expect(s.missing).toHaveLength(1);
    });
  });

  it('every state except completed-by-data is reachable and nothing completes on an empty workspace', () => {
    expect(computeWorkflow(empty()).every((s) => s.state !== 'completed')).toBe(true);
    const seen = new Set<string>();
    const inputs: WorkflowInput[] = [
      empty(), { ...empty(), products: 1 }, { ...empty(), products: 1, quoteCount: 1 },
      { ...empty(), campaigns: { ...empty().campaigns, pending_approval: 1 } }, { ...empty(), products: 1, productsWithEvidence: 1, evidenceCount: 1 },
    ];
    for (const i of inputs) for (const s of computeWorkflow(i)) seen.add(s.state);
    for (const st of ['not_started', 'in_progress', 'needs_attention', 'awaiting_approval', 'blocked', 'completed']) expect(seen.has(st)).toBe(true);
  });
});

describe('buildNextActions', () => {
  const none = (): NextActionInput => ({
    stages: computeWorkflow(empty()), campaignsPendingApproval: 0, failedRuns7d: 0, outOfStock: 0, lowStock: 0, delayedShipments: 0, deliveryExceptions: 0,
    ordersAwaitingAction: 0, returnsAwaitingDecision: 0, overdueComplaints: 0, conversationsNeedingPerson: 0, overdueFollowUps: 0, productsWithoutQuote: 0, productsWithoutEvidence: 0,
  });

  it('with nothing wrong, only suggests continuing at the first incomplete stage', () => {
    const a = buildNextActions(none());
    expect(a).toEqual([{ id: 'continue-discovery', severity: 'info', kind: 'continue_workflow', title: 'Continue: Product Discovery', detail: 'Add or import your first product', href: '/products' }]);
  });

  it('uses the exact hrefs from the spec', () => {
    const a = buildNextActions({ ...none(), campaignsPendingApproval: 1, failedRuns7d: 1, outOfStock: 1, delayedShipments: 1, ordersAwaitingAction: 1, returnsAwaitingDecision: 1, conversationsNeedingPerson: 1, overdueFollowUps: 1, productsWithoutQuote: 1, productsWithoutEvidence: 1 });
    const href = (id: string) => a.find((x) => x.id === id)?.href;
    expect(href('campaigns-pending-approval')).toBe('/campaigns?status=pending_approval');
    expect(href('failed-workflow-runs')).toBe('/automation');
    expect(href('out-of-stock')).toBe('/inventory?low=1');
    expect(href('delayed-shipments')).toBe('/fulfilment');
    expect(href('orders-awaiting-action')).toBe('/orders');
    expect(href('conversations-need-person')).toBe('/inbox');
    expect(href('overdue-follow-ups')).toBe('/follow-ups');
    expect(href('products-without-quote')).toBe('/products');
  });

  it('orders critical before warning before info, caps at 8', () => {
    const a = buildNextActions({ ...none(), campaignsPendingApproval: 1, failedRuns7d: 2, deliveryExceptions: 1, outOfStock: 1, delayedShipments: 1, ordersAwaitingAction: 1, overdueComplaints: 1, conversationsNeedingPerson: 1, overdueFollowUps: 1, returnsAwaitingDecision: 1, productsWithoutQuote: 1, productsWithoutEvidence: 1 });
    expect(a).toHaveLength(8);
    const rank = { critical: 0, warning: 1, info: 2 };
    const ranks = a.map((x) => rank[x.severity]);
    expect(ranks).toEqual([...ranks].sort());
    expect(a[0]!.severity).toBe('critical');
    expect(a.slice(0, 2).map((x) => x.id)).toEqual(['failed-workflow-runs', 'delivery-exceptions']);
  });

  it('points at the product in product scope and prefers out of stock over low stock', () => {
    const a = buildNextActions({ ...none(), productId: 'p1', productsWithoutQuote: 1, outOfStock: 1, lowStock: 4 });
    expect(a.find((x) => x.id === 'products-without-quote')!.href).toBe('/products/p1');
    expect(a.some((x) => x.id === 'low-stock')).toBe(false);
  });
});
