import type { IconName } from './Icon';

export interface NavItem {
  to: string;
  label: string;
  /** Extra path prefixes that keep this item highlighted (for example detail pages). */
  also?: string[];
  /** Highlight only on an exact path match. */
  end?: boolean;
}
export interface NavGroup {
  key: string;
  label: string;
  icon: IconName;
  /** One-line purpose, used for the page description fallback. */
  blurb: string;
  items: NavItem[];
}

/**
 * The product journey, as navigation: discover products, validate suppliers, prepare marketing, sell, automate.
 * Every existing page is reachable from here; routes were not renamed (new pages were added).
 */
export const NAV: NavGroup[] = [
  { key: 'overview', label: 'Overview', icon: 'overview', blurb: 'Where your business stands and what to do next.', items: [{ to: '/', label: 'Overview', end: true }] },
  {
    key: 'discovery', label: 'Product Discovery', icon: 'discover', blurb: 'Research, rank and compare product opportunities.',
    items: [{ to: '/products', label: 'Products', also: ['/products/compare'] }],
  },
  {
    key: 'suppliers', label: 'Suppliers & Costs', icon: 'supplier', blurb: 'Validate suppliers and confirm profitability.',
    items: [
      { to: '/suppliers', label: 'Suppliers', end: true },
      { to: '/suppliers/quotes', label: 'Quote comparison' },
      { to: '/products/import', label: 'Import quotes' },
    ],
  },
  {
    key: 'marketing', label: 'Marketing Studio', icon: 'marketing', blurb: 'Prepare, approve and measure marketing.',
    items: [
      { to: '/campaigns', label: 'Campaigns', also: ['/campaigns/'] },
      { to: '/marketing/approvals', label: 'Approvals' },
      { to: '/marketing/content', label: 'Content & Creatives' },
      { to: '/marketing/seo', label: 'SEO & Keywords' },
      { to: '/marketing/social', label: 'Social Calendar' },
      { to: '/audiences', label: 'Audiences' },
      { to: '/marketing', label: 'Ad performance', end: true },
    ],
  },
  {
    key: 'sales', label: 'Sales & Orders', icon: 'sales', blurb: 'Orders, stock, fulfilment and customers.',
    items: [
      { to: '/orders', label: 'Orders' },
      { to: '/fulfilment', label: 'Fulfilment' },
      { to: '/inventory', label: 'Inventory' },
      { to: '/returns', label: 'Returns', also: ['/complaints'] },
      { to: '/sales/report', label: 'Sales report' },
      { to: '/operations', label: 'Operations' },
      { to: '/leads', label: 'Leads' },
      { to: '/inbox', label: 'Inbox' },
      { to: '/follow-ups', label: 'Follow-ups' },
    ],
  },
  {
    key: 'automation', label: 'Automation & Integrations', icon: 'automation', blurb: 'Jobs, connections and their health.',
    items: [{ to: '/automation', label: 'Automation' }, { to: '/integrations', label: 'Integrations' }],
  },
  { key: 'settings', label: 'Workspace Settings', icon: 'settings', blurb: 'Business profile, roles and configuration.', items: [{ to: '/settings', label: 'Settings' }] },
];

const matches = (path: string, item: NavItem): boolean => {
  if (item.end) return path === item.to;
  if (path === item.to || path.startsWith(`${item.to}/`)) return true;
  return (item.also ?? []).some((p) => path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`));
};

/** The nav entry that best matches a path: the longest matching prefix wins, so /suppliers/quotes beats /suppliers. */
export function findNav(path: string): { group: NavGroup; item: NavItem } | null {
  let best: { group: NavGroup; item: NavItem; len: number } | null = null;
  for (const group of NAV) {
    for (const item of group.items) {
      if (!matches(path, item)) continue;
      const len = item.to.length;
      if (!best || len > best.len) best = { group, item, len };
    }
  }
  return best ? { group: best.group, item: best.item } : null;
}

const DETAIL_LABEL: [RegExp, string][] = [
  [/^\/products\/compare/, 'Compare'], [/^\/products\/import/, 'Import quotes'], [/^\/products\/[^/]+/, 'Product'],
  [/^\/orders\/new/, 'New order'], [/^\/orders\/[^/]+\/edit/, 'Edit draft'], [/^\/orders\/[^/]+/, 'Order'],
  [/^\/campaigns\/plan/, 'Plan a campaign'], [/^\/campaigns\/[^/]+/, 'Campaign'],
  [/^\/leads\/[^/]+/, 'Lead'], [/^\/returns\/[^/]+/, 'Return case'], [/^\/complaints\/[^/]+/, 'Complaint'],
];

export interface Crumb { label: string; to?: string }

export function breadcrumbsFor(path: string, tail?: string | null): Crumb[] {
  const hit = findNav(path);
  if (!hit) return [{ label: 'Overview', to: '/' }];
  const out: Crumb[] = [];
  if (hit.group.key !== 'overview') out.push({ label: hit.group.label, to: hit.group.items[0]!.to });
  const sub = DETAIL_LABEL.find(([re]) => re.test(path))?.[1];
  const isDetail = Boolean(sub) && path !== hit.item.to;
  if (hit.group.key === 'overview') return [{ label: 'Overview' }];
  out.push({ label: hit.item.label, to: isDetail ? hit.item.to : undefined });
  if (isDetail && sub && !(hit.item.label === sub)) out.push({ label: tail || sub });
  return out;
}
