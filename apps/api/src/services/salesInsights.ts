import { assumptionsInput, round2, type QuoteComparisonRow } from '@nexa/shared';
import type { Db } from '../db/pool.js';
import { costsForQuote, mapQuote, type QuoteRow } from './products.js';
import { REAL_ORDER_SQL } from './workflowStatus.js';
import { dubaiDate } from './workflows.js';

const addDays = (date: string, n: number): string => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// ---- quote comparison ------------------------------------------------------------------------------------------------------------

export const QUOTE_BASIS = { verified: 'Verified quotation', estimate: 'Estimated quotation', assumption: 'Assumption (not a quotation)' } as const;

/**
 * Every quote on a non-archived product with landed cost, margin and break-even CPA from the SAME functions and default
 * assumptions as the product page (costsForQuote with assumptionsInput defaults), so the numbers match exactly.
 * marginPct is the shared grossMarginPct: a ratio (0.35 means 35%).
 */
export async function quoteComparison(db: Db, ws: string, filter: { productId?: string; supplierId?: string } = {}): Promise<QuoteComparisonRow[]> {
  const params: unknown[] = [ws];
  let where = 'q.workspace_id = $1 AND p.archived_at IS NULL';
  if (filter.productId) { params.push(filter.productId); where += ` AND q.product_id = $${params.length}`; }
  if (filter.supplierId) { params.push(filter.supplierId); where += ` AND q.supplier_id = $${params.length}`; }
  const { rows } = await db.query<QuoteRow & { product_name: string; product_sku: string; product_price: number }>(
    `SELECT q.*, s.name AS supplier_name, p.name AS product_name, p.sku AS product_sku, p.selling_price_aed AS product_price
     FROM supplier_quotes q
     JOIN suppliers s ON s.workspace_id = q.workspace_id AND s.id = q.supplier_id
     JOIN products p ON p.workspace_id = q.workspace_id AND p.id = q.product_id
     WHERE ${where} ORDER BY p.name, q.created_at DESC`, params);
  const a = assumptionsInput.parse({});
  const out: QuoteComparisonRow[] = [];
  for (const r of rows) {
    const q = mapQuote(r);
    let costs;
    try { costs = costsForQuote(r.product_price, q, a); } catch { continue; } // a quote that cannot be costed is left out rather than failing the list
    out.push({
      id: q.id, productId: q.productId, productName: r.product_name, productSku: r.product_sku, productPriceAed: r.product_price,
      supplierId: q.supplierId, supplierName: q.supplierName, quality: q.quality, unitPrice: q.unitPrice, currency: q.currency, fxToAed: q.fxToAed,
      moq: q.moq, leadTimeDays: q.leadTimeDays ?? null, intlShippingPerUnitAed: q.intlShippingPerUnitAed ?? 0, shippingEntered: (q.intlShippingPerUnitAed ?? 0) > 0,
      dutyRate: q.dutyRate, clearanceHandlingPerUnitAed: q.clearanceHandlingPerUnitAed ?? 0,
      landedCostAed: costs.landedCostAed, marginAed: costs.grossProfitAed, marginPct: costs.grossMarginPct, breakEvenCpaAed: costs.breakEvenCpaAed,
      verification: q.quality === 'verified' ? 'verified' : 'unverified', basis: QUOTE_BASIS[q.quality], quotedAt: q.quotedAt, notes: q.notes ?? null,
    });
  }
  return out;
}

// ---- sales report ----------------------------------------------------------------------------------------------------------------

export const NO_ATTRIBUTION_REASON = 'No store conversion tracking exists, so orders cannot be attributed to a campaign or ad.';

export async function salesReport(db: Db, ws: string, days = 30) {
  const to = dubaiDate();
  const from = addDays(to, -(days - 1));
  const DAY = `(o.created_at AT TIME ZONE 'Asia/Dubai')::date`;
  const [daily, totals, products, cancelled] = await Promise.all([
    db.query<{ d: string; real_orders: number; real_rev: number; demo_orders: number; demo_rev: number }>(
      `SELECT ${DAY} AS d,
              count(*) FILTER (WHERE ${REAL_ORDER_SQL})::int AS real_orders, coalesce(sum(o.total_aed) FILTER (WHERE ${REAL_ORDER_SQL}), 0) AS real_rev,
              count(*) FILTER (WHERE NOT ${REAL_ORDER_SQL})::int AS demo_orders, coalesce(sum(o.total_aed) FILTER (WHERE NOT ${REAL_ORDER_SQL}), 0) AS demo_rev
       FROM orders o WHERE o.workspace_id = $1 AND o.status NOT IN ('draft','cancelled') AND ${DAY} BETWEEN $2::date AND $3::date GROUP BY 1`, [ws, from, to]),
    db.query<{ delivered: number }>(
      `SELECT count(*) FILTER (WHERE o.status = 'delivered' OR o.delivered_at IS NOT NULL)::int AS delivered
       FROM orders o WHERE o.workspace_id = $1 AND o.status NOT IN ('draft','cancelled') AND ${REAL_ORDER_SQL} AND ${DAY} BETWEEN $2::date AND $3::date`, [ws, from, to]),
    db.query<{ product_id: string; name: string; units: number; revenue: number }>(
      `SELECT oi.product_id, coalesce(p.name, max(oi.name_snapshot)) AS name, sum(oi.quantity)::int AS units, sum(oi.line_total_aed) AS revenue
       FROM order_items oi JOIN orders o ON o.workspace_id = oi.workspace_id AND o.id = oi.order_id
       LEFT JOIN products p ON p.workspace_id = oi.workspace_id AND p.id = oi.product_id
       WHERE o.workspace_id = $1 AND o.status NOT IN ('draft','cancelled') AND ${REAL_ORDER_SQL} AND ${DAY} BETWEEN $2::date AND $3::date
       GROUP BY oi.product_id, p.name ORDER BY revenue DESC, name LIMIT 10`, [ws, from, to]),
    db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM orders o WHERE o.workspace_id = $1 AND o.status = 'cancelled' AND ${REAL_ORDER_SQL} AND ${DAY} BETWEEN $2::date AND $3::date`, [ws, from, to]),
  ]);

  const byDay = new Map(daily.rows.map((r) => [r.d, r]));
  const series: { date: string; orders: number; revenueAed: number; demoOrders: number; demoRevenueAed: number }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = byDay.get(d);
    series.push({ date: d, orders: r?.real_orders ?? 0, revenueAed: round2(Number(r?.real_rev ?? 0)), demoOrders: r?.demo_orders ?? 0, demoRevenueAed: round2(Number(r?.demo_rev ?? 0)) });
  }
  const sum = (f: (s: (typeof series)[number]) => number) => round2(series.reduce((t, s) => t + f(s), 0));
  const orders = series.reduce((t, s) => t + s.orders, 0);
  const revenueAed = sum((s) => s.revenueAed);
  return {
    days, from, to, series,
    totals: {
      orders, revenueAed, demoOrders: series.reduce((t, s) => t + s.demoOrders, 0), demoRevenueAed: sum((s) => s.demoRevenueAed),
      deliveredOrders: totals.rows[0]!.delivered, cancelledOrders: cancelled.rows[0]!.n, averageOrderAed: orders > 0 ? round2(revenueAed / orders) : null,
    },
    byProduct: products.rows.map((r) => ({ productId: r.product_id, name: r.name, units: r.units, revenueAed: round2(Number(r.revenue)) })),
    attribution: { available: false as const, reason: NO_ATTRIBUTION_REASON },
    notes: [
      'Real orders are manual orders whose customer name does not contain "(demo)". Demo and test orders are shown separately and never added to real figures.',
      'Orders are counted by the Dubai calendar date they were created. Draft and cancelled orders are not counted.',
      'Revenue is the order total in AED, including delivery charges and VAT as entered.',
      'No store conversion tracking exists, so sales cannot be attributed to campaigns, ads or products promoted.',
    ],
  };
}
