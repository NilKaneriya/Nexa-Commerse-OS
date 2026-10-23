import { randomUUID } from 'node:crypto';
import { redactString } from '../redact.js';

/**
 * Boundary to an advertising platform. The marketing service only ever talks to this interface.
 *
 *   MockMarketingProvider    demo mode. Nothing is published, no ad is created, no money is spent. Results are 'simulated'.
 *   MetaMarketingProvider    the future adapter for the Meta Marketing API. It FAILS CLOSED: with no credentials it
 *                            reports "not configured", and even with credentials it refuses ("not enabled") because real
 *                            publishing is not implemented in this build. It can never return a successful live result.
 */
export interface CampaignPublishRequest {
  campaignId: string;
  name: string;
  objective: string;
  dailyBudgetAed: number;
  totalBudgetCapAed: number;
  startDate: string;
  endDate: string;
  productName: string;
  adSets: { name: string; dailyBudgetAed: number; audience: { ageMin: number; ageMax: number; genders: string[]; locations: string[]; interests: string[] } | null }[];
  creatives: { headline: string; primaryText: string; callToAction: string }[];
  /** Same key means the same logical action: a repeat must not create a second campaign. */
  idempotencyKey: string;
}

export interface ProviderResult {
  externalId: string;
  /** simulated = accepted by the mock only. live = accepted by a real platform. */
  delivery: 'simulated' | 'live';
}

export interface MarketingProvider {
  readonly name: string;
  readonly mode: 'mock' | 'live';
  activateCampaign(request: CampaignPublishRequest): Promise<ProviderResult>;
  pauseCampaign(externalId: string | null, idempotencyKey: string): Promise<void>;
  resumeCampaign(externalId: string | null, idempotencyKey: string): Promise<void>;
  completeCampaign(externalId: string | null, idempotencyKey: string): Promise<void>;
}

export class MarketingProviderError extends Error {
  constructor(message: string, public readonly code: 'not_configured' | 'not_enabled' | 'rejected' | 'unavailable') { super(message); }
}

// ---- mock ----------------------------------------------------------------------------

export type MockCall = { action: 'activate' | 'pause' | 'resume' | 'complete'; key: string; externalId?: string | null; campaignId?: string };

export class MockMarketingProvider implements MarketingProvider {
  readonly name = 'mock';
  readonly mode = 'mock' as const;
  /** Everything the app asked this provider to do, in this process only. Nothing leaves the computer. */
  readonly calls: MockCall[] = [];
  failNext = false;
  private readonly activated = new Map<string, ProviderResult>();

  private maybeFail() {
    if (this.failNext) { this.failNext = false; throw new MarketingProviderError('Simulated provider outage', 'unavailable'); }
  }
  async activateCampaign(r: CampaignPublishRequest): Promise<ProviderResult> {
    this.maybeFail();
    const previous = this.activated.get(r.idempotencyKey);
    if (previous) return previous;
    const result: ProviderResult = { externalId: `mock-campaign-${randomUUID()}`, delivery: 'simulated' };
    this.activated.set(r.idempotencyKey, result);
    this.calls.push({ action: 'activate', key: r.idempotencyKey, externalId: result.externalId, campaignId: r.campaignId });
    return result;
  }
  async pauseCampaign(externalId: string | null, key: string) { this.maybeFail(); this.calls.push({ action: 'pause', key, externalId }); }
  async resumeCampaign(externalId: string | null, key: string) { this.maybeFail(); this.calls.push({ action: 'resume', key, externalId }); }
  async completeCampaign(externalId: string | null, key: string) { this.maybeFail(); this.calls.push({ action: 'complete', key, externalId }); }
}

// ---- Meta Marketing API (future, fail closed) ---------------------------------------------

export interface MetaConfig {
  appId?: string;
  appSecret?: string;
  accessToken?: string;
  /** Ad account id, for example act_1234567890. */
  adAccountId?: string;
  pageId?: string;
}

export const META_REQUIRED_CREDENTIALS: { key: keyof MetaConfig; env: string; what: string }[] = [
  { key: 'appId', env: 'META_APP_ID', what: 'Meta developer app id (a Business-type app)' },
  { key: 'appSecret', env: 'META_APP_SECRET', what: 'Meta app secret' },
  { key: 'accessToken', env: 'META_ACCESS_TOKEN', what: 'System-user access token with ads_management and ads_read (after App Review / Advanced Access)' },
  { key: 'adAccountId', env: 'META_AD_ACCOUNT_ID', what: 'Ad account id (act_…) that is linked to a verified Business Manager' },
  { key: 'pageId', env: 'META_PAGE_ID', what: 'Facebook Page id the ads run as' },
];

/** Names (never values) of the credentials that are still missing. */
export function missingMetaCredentials(config: MetaConfig | null): string[] {
  return META_REQUIRED_CREDENTIALS.filter((c) => !config?.[c.key]).map((c) => c.env);
}

/**
 * Future adapter for the Meta Marketing API (Graph API, ad account endpoints). It deliberately does nothing:
 *  - no credentials: every call fails with `not_configured`;
 *  - credentials present: every call still fails with `not_enabled`, because the real calls do not exist yet.
 * No code path returns a live result, so a live success can never be simulated. Credentials stay on the server and are
 * redacted from error messages and from JSON serialisation.
 */
export class MetaMarketingProvider implements MarketingProvider {
  readonly name = 'meta';
  readonly mode = 'live' as const;
  constructor(private readonly config: MetaConfig | null = null) {}

  private refuse(): never {
    const missing = missingMetaCredentials(this.config);
    if (missing.length > 0) {
      throw new MarketingProviderError(`Meta Ads is not configured. Missing: ${missing.join(', ')}. The campaign stays in demo mode.`, 'not_configured');
    }
    throw new MarketingProviderError('Publishing to Meta is not enabled in this build. Nothing was sent and no money was spent.', 'not_enabled');
  }
  async activateCampaign(_request: CampaignPublishRequest): Promise<ProviderResult> { return this.refuse(); }
  async pauseCampaign(_externalId: string | null, _idempotencyKey: string): Promise<void> { return this.refuse(); }
  async resumeCampaign(_externalId: string | null, _idempotencyKey: string): Promise<void> { return this.refuse(); }
  async completeCampaign(_externalId: string | null, _idempotencyKey: string): Promise<void> { return this.refuse(); }

  /** Never serialise credentials, even by accident (JSON.stringify, logging). */
  toJSON() { return { name: this.name, mode: this.mode, configured: missingMetaCredentials(this.config).length === 0 }; }
  toString() { return 'MetaMarketingProvider(credentials hidden)'; }
  /** For callers that build error text: removes any credential value from a string. */
  redact(text: string): string {
    return redactString(text, [this.config?.accessToken, this.config?.appSecret, this.config?.appId, this.config?.adAccountId, this.config?.pageId]);
  }
}

// ---- registry ---------------------------------------------------------------------------

/**
 * Chooses the provider for a workspace. The mock is used unless the workspace's meta_ads integration is marked `live`,
 * in which case the fail-closed Meta adapter is returned and every action is refused with a clear message.
 */
export class MarketingProviderRegistry {
  readonly mock: MockMarketingProvider;
  constructor(mock: MockMarketingProvider = new MockMarketingProvider(), private readonly metaConfig: MetaConfig | null = null) { this.mock = mock; }
  forMode(integrationMode: string | undefined): MarketingProvider {
    return integrationMode === 'live' ? new MetaMarketingProvider(this.metaConfig) : this.mock;
  }
  metaStatus() { return { missing: missingMetaCredentials(this.metaConfig), required: META_REQUIRED_CREDENTIALS.map(({ env, what }) => ({ env, what })) }; }
}
