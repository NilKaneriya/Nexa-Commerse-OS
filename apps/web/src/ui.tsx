import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ORDER_STATUS_LABEL, RETURN_STATUS_LABEL, SHIPMENT_STATUS_LABEL } from '@nexa/shared';
import { ErrorPanel, PageSkeleton } from './components/Feedback';
import type { Consent, DataQuality, Stage } from './types';

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fn, deps);
  useEffect(() => {
    let live = true;
    setLoading(true);
    run().then(
      (d) => { if (live) { setData(d); setError(null); setLoading(false); } },
      (e: unknown) => { if (live) { setError(e instanceof Error ? e.message : 'Something went wrong'); setLoading(false); } },
    );
    return () => { live = false; };
  }, [run, tick]);
  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}

export function Async<T>({ state, children }: { state: AsyncState<T>; children: (d: T) => ReactNode }) {
  if (state.loading && !state.data) return <PageSkeleton rows={4} />;
  if (state.error) return <ErrorPanel title={state.error} onRetry={state.reload} />;
  return state.data ? <>{children(state.data)}</> : null;
}

export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;

export const QualityBadge = ({ q }: { q: DataQuality }) => <span className={`badge q-${q}`}>{q}</span>;

export const DemoBadge = ({ mode }: { mode: 'mock' | 'live' | 'disabled' }) => (
  <span className={`badge mode-${mode}`}>{mode === 'mock' ? 'DEMO MODE' : mode}</span>
);

export const BAND_LABEL: Record<string, string> = {
  strong_candidate: 'Strong candidate',
  worth_testing: 'Worth testing',
  weak: 'Weak',
  insufficient_data: 'Insufficient data',
};
export const BandBadge = ({ band }: { band: string }) => <span className={`badge band-${band}`}>{BAND_LABEL[band] ?? band}</span>;

export function Notice({ kind, children }: { kind: 'error' | 'success' | 'info'; children: ReactNode }) {
  return <div className={`notice ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</div>;
}

export const fmtDate = (s: string): string =>
  new Date(s).toLocaleString('en-AE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Dubai' });

export const STAGE_LABEL: Record<Stage, string> = { new: 'New', contacted: 'Contacted', qualified: 'Qualified', proposal: 'Proposal', won: 'Won', lost: 'Lost' };
export const StageBadge = ({ stage }: { stage: Stage }) => <span className={`badge stage-${stage}`}>{STAGE_LABEL[stage]}</span>;

export const CONSENT_LABEL: Record<Consent, string> = { unknown: 'Consent unknown', requested: 'Consent requested', granted: 'Consent granted', withdrawn: 'Opted out' };
export const ConsentBadge = ({ consent }: { consent: Consent }) => <span className={`badge consent-${consent}`}>{CONSENT_LABEL[consent]}</span>;

export const SOURCE_LABEL: Record<string, string> = {
  manual: 'Manual entry', website_form: 'Website form', whatsapp: 'WhatsApp', instagram: 'Instagram', meta_lead_ad: 'Meta lead ad',
  referral: 'Referral', event: 'Event', import: 'Import', other: 'Other',
};

export const CAMPAIGN_STATUS_LABEL: Record<string, string> = {
  draft: 'Draft', pending_approval: 'Pending approval', approved: 'Approved', active: 'Active (simulated)', paused: 'Paused', completed: 'Completed',
};
export const CampaignStatusBadge = ({ status }: { status: string }) => <span className={`badge cstatus-${status}`}>{CAMPAIGN_STATUS_LABEL[status] ?? status}</span>;

/** Shown wherever numbers are generated for the demo. They must never be mistaken for Meta account data. */
export const SimulatedBadge = () => <span className="badge sim" title="Generated for demonstration. Not Meta account data.">SIMULATED</span>;

export const SEVERITY_LABEL: Record<string, string> = { high: 'High risk', medium: 'Warning', info: 'Note' };

// ---- Phase 5 ---------------------------------------------------------------------------------------------------------
export const OrderStatusBadge = ({ status }: { status: string }) => <span className={`badge ostatus-${status}`}>{ORDER_STATUS_LABEL[status as keyof typeof ORDER_STATUS_LABEL] ?? status}</span>;
export const ShipmentBadge = ({ status }: { status: string }) => <span className={`badge sstatus-${status}`}>{SHIPMENT_STATUS_LABEL[status as keyof typeof SHIPMENT_STATUS_LABEL] ?? status}</span>;
export const ReturnBadge = ({ status }: { status: string }) => <span className={`badge rstatus-${status}`}>{RETURN_STATUS_LABEL[status as keyof typeof RETURN_STATUS_LABEL] ?? status}</span>;
export const ComplaintBadge = ({ status }: { status: string }) => <span className={`badge cmstatus-${status}`}>{status}</span>;
export const SeverityDot = ({ severity }: { severity: string }) => <span className={`badge sev-${severity}`}>{severity}</span>;

/** Shown on every page that touches shipping, payments or the store. Nothing here is connected to a real service. */
export const OpsDemoBanner = ({ what }: { what: string }) => (
  <div className="notice warn demo-banner"><strong>DEMO MODE.</strong> {what} <span className="badge sim">SIMULATED</span></div>
);

export const EVENT_LABEL: Record<string, string> = {
  'order.created': 'Order created', 'order.edited': 'Draft edited', 'order.status': 'Status changed', 'order.payment_recorded': 'Payment recorded',
  'shipment.packed': 'Packed', 'shipment.shipped': 'Shipped', 'shipment.out_for_delivery': 'Out for delivery', 'shipment.delivered': 'Delivered', 'shipment.exception': 'Delivery exception',
  'shipment.exception_resolved': 'Exception resolved', 'shipment.cancelled': 'Shipment cancelled',
  'return.requested': 'Return requested', 'return.approved': 'Return approved', 'return.rejected': 'Return rejected', 'return.withdrawn': 'Return withdrawn',
  'return.refund_simulated': 'Refund simulated (demo)', 'return.completed': 'Return completed', 'return.assigned': 'Owner changed',
  'complaint.created': 'Complaint opened', 'complaint.status': 'Status changed', 'complaint.assigned': 'Owner changed', 'complaint.severity': 'Severity changed', 'complaint.note': 'Note',
  'inventory.adjusted': 'Stock adjusted',
};
