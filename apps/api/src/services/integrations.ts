import type { IntegrationInfo } from '@nexa/shared';
import type { OpsProviderRegistry } from '../adapters/opsProviders.js';
import type { MarketingProviderRegistry } from '../adapters/marketingProvider.js';
import type { Db } from '../db/pool.js';
import { notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';
import { METRICS_KEY } from './marketingMetrics.js';

type Mode = IntegrationInfo['mode'];
type Cred = { env: string; what: string };

/** Credential NAMES (never values) for WhatsApp. The project documents the official Cloud API requirements; there is no config reader for them yet. */
export const WHATSAPP_CREDENTIALS: Cred[] = [
  { env: 'WHATSAPP_ACCESS_TOKEN', what: 'Permanent system-user access token with whatsapp_business_messaging permission' },
  { env: 'WHATSAPP_PHONE_NUMBER_ID', what: 'Id of the WhatsApp Business phone number registered to the Cloud API' },
  { env: 'WHATSAPP_APP_SECRET', what: 'Meta app secret, used to verify webhook signatures' },
  { env: 'WHATSAPP_VERIFY_TOKEN', what: 'Token you choose to verify the webhook subscription' },
];
export const AI_CREDENTIALS: Cred[] = [{ env: 'AI_PROVIDER_API_KEY', what: 'API key for a language model provider (no model is used in this build)' }];

export const PROVIDERS = ['n8n', 'whatsapp', 'meta_ads', 'shipping', 'payment', 'store', 'ai_provider'] as const;
export type ProviderKey = (typeof PROVIDERS)[number];

interface Def { label: string; purpose: string; permissions: string[]; capabilities: string[]; instructions: string; canTest: boolean; live: boolean }
const DEFS: Record<ProviderKey, Def> = {
  n8n: {
    label: 'n8n automation engine', purpose: 'Runs the scheduled and background workflows (score refresh, alerts, daily summary, metrics refresh).',
    permissions: [], capabilities: ['Scheduled score refresh', 'Operations alerts', 'Daily summary', 'Simulated campaign metrics refresh'],
    instructions: 'n8n runs on this computer for internal use only. Start it with the project services script. Clients never see the n8n editor.', canTest: true, live: true,
  },
  whatsapp: {
    label: 'WhatsApp Business', purpose: 'Customer conversations in the inbox.',
    permissions: ['whatsapp_business_messaging', 'whatsapp_business_management'], capabilities: ['Demo: simulated conversations and replies (nothing is sent)'],
    instructions: 'Real messaging needs the official WhatsApp Business Platform (Cloud API), approved templates and an administrator switching the integration to live. Real sending is not enabled in this build.', canTest: true, live: false,
  },
  meta_ads: {
    label: 'Meta Ads', purpose: 'Publishing and measuring ad campaigns.',
    permissions: ['ads_management', 'ads_read'], capabilities: ['Demo: campaign planning, approval and SIMULATED metrics (not a Meta sync; nothing is published or spent)'],
    instructions: 'Metrics shown are simulated by the demo provider. Real publishing needs a Meta app, a verified ad account and approved permissions, and is not enabled in this build.', canTest: true, live: false,
  },
  shipping: {
    label: 'Shipping carrier', purpose: 'Booking shipments and tracking deliveries.',
    permissions: ['Create shipments', 'Read tracking'], capabilities: ['Demo: simulated shipment booking and tracking'],
    instructions: 'Needs an API account with a courier or aggregator. Real booking is not enabled in this build.', canTest: true, live: false,
  },
  payment: {
    label: 'Payment provider', purpose: 'Instructing refunds.',
    permissions: ['Refunds'], capabilities: ['Demo: simulated refunds'],
    instructions: 'Needs a payment provider account with refunds permission. Real refunds are not enabled in this build.', canTest: true, live: false,
  },
  store: {
    label: 'Online store', purpose: 'Importing orders from your store.',
    permissions: ['Read orders'], capabilities: ['Demo: sample orders (not read from a real store)'],
    instructions: 'Needs the store URL and an admin API token with orders read scope. Real import is not enabled in this build.', canTest: true, live: false,
  },
  ai_provider: {
    label: 'AI provider', purpose: 'Drafting replies and plans.',
    permissions: [], capabilities: ['Demo: deterministic rule-based drafts and plans (not a language model)'],
    instructions: 'No language model is used in this build. Drafts are rule-based, grounded in your database, and always need human approval.', canTest: true, live: false,
  },
};

export interface IntegrationDeps { db: Db; ops: OpsProviderRegistry; marketing: MarketingProviderRegistry; n8nProbe: () => Promise<boolean> }

const iso = (v: unknown): string | null => (v ? new Date(v as string | Date).toISOString() : null);

function credentialsFor(d: IntegrationDeps, p: ProviderKey): { required: Cred[]; missing: string[] } {
  if (p === 'meta_ads') { const m = d.marketing.metaStatus(); return { required: m.required, missing: m.missing }; }
  if (p === 'shipping' || p === 'payment' || p === 'store') {
    const r = d.ops.required()[p === 'shipping' ? 'carrier' : p];
    return { required: r.required, missing: r.missing };
  }
  if (p === 'whatsapp') return { required: WHATSAPP_CREDENTIALS, missing: WHATSAPP_CREDENTIALS.map((c) => c.env) };
  if (p === 'ai_provider') return { required: AI_CREDENTIALS, missing: AI_CREDENTIALS.map((c) => c.env) };
  return { required: [], missing: [] };
}

async function modes(db: Db, ws: string): Promise<Map<string, Mode>> {
  const { rows } = await db.query<{ provider: string; mode: Mode }>('SELECT provider, mode FROM integration_status WHERE workspace_id = $1', [ws]);
  return new Map(rows.map((r) => [r.provider, r.mode]));
}

async function runFacts(db: Db, ws: string) {
  const [ok, fail, metrics] = await Promise.all([
    db.query(`SELECT max(finished_at) AS at FROM workflow_runs WHERE workspace_id = $1 AND status = 'succeeded'`, [ws]),
    db.query(`SELECT error, coalesce(finished_at, started_at) AS at FROM workflow_runs WHERE workspace_id = $1 AND status = 'failed' ORDER BY coalesce(finished_at, started_at) DESC LIMIT 1`, [ws]),
    db.query(`SELECT max(finished_at) AS at FROM workflow_runs WHERE workspace_id = $1 AND status = 'succeeded' AND workflow_key = $2`, [ws, METRICS_KEY]),
  ]);
  return {
    n8nSuccess: iso(ok.rows[0]?.at), n8nError: (fail.rows[0]?.error as string | null | undefined) ?? (fail.rows[0] ? 'Run failed without a message' : null), n8nErrorAt: iso(fail.rows[0]?.at),
    metricsSuccess: iso(metrics.rows[0]?.at),
  };
}

function build(p: ProviderKey, mode: Mode, d: IntegrationDeps, facts: Awaited<ReturnType<typeof runFacts>>, n8nUp: boolean | null): IntegrationInfo {
  const def = DEFS[p];
  const creds = credentialsFor(d, p);
  let status: IntegrationInfo['status'];
  let connected = false;
  if (p === 'n8n') { connected = n8nUp === true; status = connected ? 'connected' : 'error'; }
  else if (mode === 'mock') status = 'demo';
  else if (mode === 'disabled' || creds.missing.length > 0) status = 'not_configured';
  else status = 'error'; // live was selected and credentials exist, but live calls are not implemented in this build
  const isN8n = p === 'n8n';
  return {
    provider: p, label: def.label, purpose: def.purpose, mode, status, connected, demo: mode !== 'live',
    requiredPermissions: def.permissions, missingCredentials: creds.missing, requiredCredentials: creds.required,
    capabilities: def.capabilities,
    lastSuccessAt: isN8n ? facts.n8nSuccess : p === 'meta_ads' ? facts.metricsSuccess : null,
    lastError: isN8n ? facts.n8nError : null, lastErrorAt: isN8n ? facts.n8nErrorAt : null,
    retry: isN8n ? (connected ? null : 'Start n8n with the project services script, then press Test connection.') : null,
    instructions: def.instructions, canTest: def.canTest, liveEnabledInThisBuild: def.live,
  };
}

export async function listIntegrations(d: IntegrationDeps, ws: string): Promise<IntegrationInfo[]> {
  const [m, facts, n8nUp] = await Promise.all([modes(d.db, ws), runFacts(d.db, ws), d.n8nProbe().catch(() => false)]);
  return PROVIDERS.map((p) => build(p, m.get(p) ?? 'mock', d, facts, p === 'n8n' ? n8nUp : null));
}

export interface IntegrationTestResult { provider: string; ok: boolean; result: string; message: string; testedAt: string }

/** Never calls anything external except the n8n health check. Always audited, with no secrets. */
export async function testIntegration(d: IntegrationDeps, ws: string, provider: string, actor: Actor): Promise<IntegrationTestResult> {
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw notFound('Integration');
  const p = provider as ProviderKey;
  const mode = (await modes(d.db, ws)).get(p) ?? 'mock';
  let ok = false; let result: string; let message: string;
  if (p === 'n8n') {
    ok = await d.n8nProbe().catch(() => false);
    result = ok ? 'connected' : 'unreachable';
    message = ok ? 'n8n answered its health check.' : 'n8n did not answer its health check. Start it with the project services script and try again.';
  } else if (mode === 'mock') {
    result = 'demo'; message = `${DEFS[p].label} is in demo mode: it needs no connection and nothing external was contacted.`;
  } else {
    const missing = credentialsFor(d, p).missing;
    if (missing.length > 0) { result = 'not_configured'; message = `${DEFS[p].label} is not configured. Missing: ${missing.join(', ')}. Nothing external was contacted.`; }
    else { result = 'not_enabled'; message = `Live ${DEFS[p].label} is not enabled in this build. Nothing external was contacted.`; }
  }
  await audit(d.db, { workspaceId: ws, actor, action: 'integration.tested', entityType: 'integration', metadata: { provider: p, ok, result } });
  return { provider: p, ok, result, message, testedAt: new Date().toISOString() };
}
