import { buildNextActions, computeWorkflow, type WorkflowInput, type WorkflowResponse } from '@nexa/shared';
import type { Db } from '../db/pool.js';
import { notFound } from '../errors.js';
import { leadsSummary } from './leads.js';
import { marketingSummary } from './marketing.js';
import { integrationMode } from './orders.js';
import { operationsSummary } from './operations.js';

/**
 * A real order: counted in sales. Everything else that is not a draft or cancelled order is demo/test and is reported
 * separately, never added to real figures. Shared by the workflow stage and the sales report.
 */
export const REAL_ORDER_SQL = `(o.source = 'manual' AND o.customer_name NOT ILIKE '%(demo)%')`;

const iso = (v: unknown): string | null => (v ? new Date(v as string | Date).toISOString() : null);

/** Counts and timestamps for the workflow. Every query is filtered by workspace; product scope narrows to one product. */
export async function gatherWorkflowInput(db: Db, ws: string, productId?: string): Promise<WorkflowInput & { productsWithoutQuote: number; productsWithoutEvidence: number }> {
  const scope = productId ? 'p.id = $2' : `p.archived_at IS NULL AND p.status <> 'rejected'`;
  const params = productId ? [ws, productId] : [ws];
  const campaignScope = productId ? 'AND c.product_id = $2' : '';
  const orderScope = productId ? `AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.workspace_id = o.workspace_id AND oi.order_id = o.id AND oi.product_id = $2)` : '';

  const [a, camp, cre, orders, metaMode] = await Promise.all([
    db.query(
      `WITH ps AS (SELECT p.id FROM products p WHERE p.workspace_id = $1 AND ${scope}),
            q AS (SELECT * FROM supplier_quotes WHERE workspace_id = $1 AND product_id IN (SELECT id FROM ps)),
            e AS (SELECT * FROM product_evidence WHERE workspace_id = $1 AND product_id IN (SELECT id FROM ps)),
            s AS (SELECT * FROM product_scores WHERE workspace_id = $1 AND product_id IN (SELECT id FROM ps))
       SELECT (SELECT count(*) FROM ps)::int AS products,
              (SELECT count(*) FROM e)::int AS evidence_count,
              (SELECT count(DISTINCT product_id) FROM e)::int AS products_with_evidence,
              (SELECT max(created_at) FROM e) AS latest_evidence_at,
              (SELECT count(*) FROM q)::int AS quote_count,
              (SELECT count(*) FROM q WHERE quality = 'verified')::int AS verified_quotes,
              (SELECT count(*) FROM q WHERE intl_shipping_per_unit_aed > 0)::int AS quotes_with_shipping,
              (SELECT max(created_at) FROM q) AS latest_quote_at,
              (SELECT count(DISTINCT product_id) FROM q WHERE intl_shipping_per_unit_aed > 0)::int AS products_with_shipping,
              (SELECT count(DISTINCT product_id) FROM q WHERE intl_shipping_per_unit_aed > 0 AND product_id IN (SELECT product_id FROM s))::int AS economics_ready,
              (SELECT count(*) FROM s)::int AS score_count,
              (SELECT max(computed_at) FROM s) AS latest_score_at,
              (SELECT count(*) FROM ps WHERE id NOT IN (SELECT product_id FROM q))::int AS without_quote,
              (SELECT count(*) FROM ps WHERE id NOT IN (SELECT product_id FROM e))::int AS without_evidence`, params),
    db.query<{ status: string; n: number; latest: Date }>(
      `SELECT c.status, count(*)::int AS n, max(c.updated_at) AS latest FROM campaigns c WHERE c.workspace_id = $1 ${campaignScope} GROUP BY c.status`, params),
    db.query(
      `SELECT count(*)::int AS n, max(cr.created_at) AS latest FROM creatives cr JOIN campaigns c ON c.workspace_id = cr.workspace_id AND c.id = cr.campaign_id
       WHERE cr.workspace_id = $1 AND cr.status = 'active' AND c.status <> 'completed' ${campaignScope}`, params),
    db.query(
      `SELECT count(*) FILTER (WHERE is_real)::int AS real_orders, count(*) FILTER (WHERE NOT is_real)::int AS demo_orders,
              count(*) FILTER (WHERE is_real AND (status = 'delivered' OR delivered_at IS NOT NULL))::int AS delivered, max(created_at) FILTER (WHERE is_real) AS latest_real
       FROM (SELECT o.status, o.delivered_at, o.created_at, ${REAL_ORDER_SQL} AS is_real FROM orders o
             WHERE o.workspace_id = $1 AND o.status NOT IN ('draft','cancelled') ${orderScope}) x`, params),
    integrationMode(db, ws, 'meta_ads'),
  ]);

  const r = a.rows[0]!;
  const c = { draft: 0, pending_approval: 0, approved: 0, active: 0, paused: 0, completed: 0 };
  let latestCampaign: Date | null = null;
  for (const row of camp.rows) {
    if (row.status in c) c[row.status as keyof typeof c] = row.n;
    if (row.latest && (!latestCampaign || row.latest > latestCampaign)) latestCampaign = row.latest;
  }
  const o = orders.rows[0]!;
  return {
    scope: productId ? 'product' : 'workspace', productId: productId ?? null,
    products: r.products, evidenceCount: r.evidence_count, productsWithEvidence: r.products_with_evidence, latestEvidenceAt: iso(r.latest_evidence_at),
    quoteCount: r.quote_count, verifiedQuoteCount: r.verified_quotes, quotesWithShipping: r.quotes_with_shipping, latestQuoteAt: iso(r.latest_quote_at),
    productsWithShippingQuote: r.products_with_shipping, productsEconomicsReady: r.economics_ready, scoreCount: r.score_count, latestScoreAt: iso(r.latest_score_at),
    creativeCount: cre.rows[0]!.n, latestCreativeAt: iso(cre.rows[0]!.latest),
    campaigns: c, latestCampaignAt: iso(latestCampaign), metaMode,
    realOrders: o.real_orders, demoOrders: o.demo_orders, deliveredRealOrders: o.delivered, latestRealOrderAt: iso(o.latest_real),
    productsWithoutQuote: r.without_quote, productsWithoutEvidence: r.without_evidence,
  };
}

async function failedRunsLast7Days(db: Db, ws: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM workflow_runs WHERE workspace_id = $1 AND status = 'failed' AND started_at > now() - interval '7 days'`, [ws]);
  return rows[0]!.n;
}

export async function getWorkflow(db: Db, ws: string, userId: string, productId?: string): Promise<WorkflowResponse> {
  if (productId) {
    const found = await db.query('SELECT 1 FROM products WHERE workspace_id = $1 AND id = $2', [ws, productId]);
    if (!found.rows[0]) throw notFound('Product');
  }
  const input = await gatherWorkflowInput(db, ws, productId);
  const stages = computeWorkflow(input);

  const campaignsPendingApproval = input.campaigns.pending_approval;
  const base = { stages, productId: productId ?? null, campaignsPendingApproval, productsWithoutQuote: input.productsWithoutQuote, productsWithoutEvidence: input.productsWithoutEvidence };
  let nextActions;
  if (productId) {
    // Operations, inbox and automation are workspace-wide and say nothing about one product.
    nextActions = buildNextActions({
      ...base, failedRuns7d: 0, outOfStock: 0, lowStock: 0, delayedShipments: 0, deliveryExceptions: 0, ordersAwaitingAction: 0,
      returnsAwaitingDecision: 0, overdueComplaints: 0, conversationsNeedingPerson: 0, overdueFollowUps: 0,
    });
  } else {
    const [ops, mk, crm, failed] = await Promise.all([operationsSummary(db, ws), marketingSummary(db, ws), leadsSummary(db, ws, userId), failedRunsLast7Days(db, ws)]);
    nextActions = buildNextActions({
      ...base, campaignsPendingApproval: mk.byStatus.pending_approval ?? 0, failedRuns7d: failed, outOfStock: ops.inventory.outOfStock, lowStock: ops.inventory.lowStock,
      delayedShipments: ops.fulfilment.delayed, deliveryExceptions: ops.fulfilment.exceptions, ordersAwaitingAction: ops.orders.awaitingAction,
      returnsAwaitingDecision: ops.returns.awaitingDecision, overdueComplaints: ops.complaints.overdue, conversationsNeedingPerson: crm.needsHuman, overdueFollowUps: crm.followUpsOverdue,
    });
  }

  const notes = [
    'Stages are computed from saved records only. Visiting a page never changes them.',
    'Demo and test records are excluded from the sales stage.',
    'SEO keyword data and a social calendar are not connected in this version, so that stage cannot be completed.',
    'No store conversion tracking exists, so sales cannot be attributed to a campaign and the sales stage cannot be completed.',
  ];
  if (input.metaMode !== 'live') notes.push('Meta Ads is not connected: campaigns are simulated and nothing is published or spent.');
  if (productId) notes.push('Product view: only this product\'s evidence, quotes, scores and campaigns are used, and only orders containing this product are counted.');
  return { generatedAt: new Date().toISOString(), scope: productId ? 'product' : 'workspace', stages, nextActions, notes };
}
