import type { Notification } from '../types';

/** Where a notification should take the user. Every kind of alert links to the record that needs attention. */
export function notificationLink(n: Notification): string | null {
  if (n.leadId) return `/leads/${n.leadId}`;
  switch (n.entityType) {
    case 'order': return `/orders/${n.entityId}`;
    case 'product': return '/inventory?low=1';
    case 'campaign': return `/campaigns/${n.entityId}`;
    case 'complaint': return `/complaints/${n.entityId}`;
    case 'return': return `/returns/${n.entityId}`;
    case 'summary': return '/operations';
    default: return null;
  }
}
