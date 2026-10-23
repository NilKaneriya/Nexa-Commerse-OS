import type { ProductRow } from '../types';

export interface ProductNext { label: string; to: string }

/**
 * The single most useful next step for one product, derived only from what is recorded about it.
 * The order follows the journey: evidence, supplier, shipping cost, score, then marketing.
 */
export function nextActionFor(p: ProductRow): ProductNext {
  const page = `/products/${p.id}`;
  if (p.archivedAt) return { label: 'Archived', to: page };
  if (p.evidenceCount === 0) return { label: 'Add demand evidence', to: page };
  if (p.supplierStatus === 'none') return { label: 'Request a supplier quote', to: page };
  if (p.supplierStatus === 'unverified') return { label: 'Verify the supplier quote', to: page };
  if (p.economics && !p.economics.shippingEntered) return { label: 'Enter shipping cost', to: page };
  if (!p.latestScore) return { label: 'Save a score snapshot', to: page };
  if (p.status === 'idea' || p.status === 'researching') return { label: 'Shortlist the product', to: page };
  return { label: 'Plan a campaign', to: '/campaigns/plan' };
}

/** Orders made from demo data or the demo store are never counted as real sales. */
export const isDemoOrder = (o: { demoSource?: boolean; customer: { name: string } }): boolean => Boolean(o.demoSource) || /\(demo\)/i.test(o.customer.name);
