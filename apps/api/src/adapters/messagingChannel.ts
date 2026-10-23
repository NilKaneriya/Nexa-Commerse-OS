import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Boundary to a messaging provider. The inbox only ever talks to this interface.
 *
 *   MockChannel              demo mode. Accepts messages and records them in memory. Nothing leaves this computer.
 *   WhatsAppBusinessChannel  the future adapter for the OFFICIAL WhatsApp Business Platform (Cloud API).
 *                            It cannot send anything yet: see the class comment.
 *
 * WhatsApp Web scraping, unofficial libraries and personal-account automation are deliberately not supported.
 */
export interface OutboundMessage {
  conversationId: string;
  /** Customer address on the channel. For WhatsApp this is the E.164 phone number. */
  to: string;
  text: string;
  /** Lets the provider (and the mock) ignore a repeated send of the same logical message. */
  idempotencyKey: string;
}

export interface SendResult {
  providerMessageId: string;
  /** simulated = accepted by the mock only; sent = accepted by a real provider. */
  delivery: 'simulated' | 'sent';
}

export interface InboundMessage {
  from: string;
  fromName: string | null;
  text: string;
  providerMessageId: string;
  receivedAt: Date;
}

export interface MessagingChannel {
  readonly name: string;
  readonly mode: 'mock' | 'live';
  send(message: OutboundMessage): Promise<SendResult>;
  /** Checks that a webhook call really came from the provider (signature). */
  verifyWebhook(rawBody: string, headers: Record<string, string | undefined>): boolean;
  /** Turns a provider webhook payload into inbound messages. */
  parseInbound(payload: unknown): InboundMessage[];
}

export class ChannelError extends Error {
  constructor(message: string, public readonly code: 'not_configured' | 'not_enabled' | 'send_failed' | 'unsupported') { super(message); }
}

// ---- mock -------------------------------------------------------------------

export class MockChannel implements MessagingChannel {
  readonly name = 'mock';
  readonly mode = 'mock' as const;
  /** Everything "sent" in this process, for tests and debugging. Never persisted, never delivered. */
  readonly outbox: (OutboundMessage & { providerMessageId: string })[] = [];
  failNext = false;
  private readonly seen = new Map<string, SendResult>();

  async send(message: OutboundMessage): Promise<SendResult> {
    if (this.failNext) { this.failNext = false; throw new ChannelError('Simulated provider outage', 'send_failed'); }
    const previous = this.seen.get(message.idempotencyKey);
    if (previous) return previous;
    const result: SendResult = { providerMessageId: `mock-${randomUUID()}`, delivery: 'simulated' };
    this.seen.set(message.idempotencyKey, result);
    this.outbox.push({ ...message, providerMessageId: result.providerMessageId });
    return result;
  }
  verifyWebhook(): boolean { throw new ChannelError('The mock channel has no webhook', 'unsupported'); }
  parseInbound(): InboundMessage[] { throw new ChannelError('The mock channel has no webhook', 'unsupported'); }
}

// ---- WhatsApp Business Platform (future) ---------------------------------------

export interface WhatsAppBusinessConfig {
  phoneNumberId: string;
  accessToken: string;
  /** Meta app secret, used to verify the X-Hub-Signature-256 header on webhook calls. */
  appSecret: string;
}

export const WHATSAPP_REQUIRED_CREDENTIALS = [
  'A Meta developer app with the WhatsApp product added',
  'A verified Meta Business account (Business Verification)',
  'A WhatsApp Business phone number registered to the Cloud API (not a personal WhatsApp account)',
  'A permanent system-user access token with whatsapp_business_messaging permission',
  'The app secret, to verify webhook signatures',
  'Approved message templates for any message sent outside the 24-hour customer service window',
];

/**
 * Adapter for the official WhatsApp Business Platform (Cloud API).
 *
 * What exists now: pure, offline pieces that follow Meta's documented formats, so they can be unit-tested and
 * reviewed before any credentials exist: webhook signature verification (HMAC-SHA256 of the raw body with the app
 * secret, header `X-Hub-Signature-256: sha256=...`) and parsing of the webhook payload shape
 * (`entry[].changes[].value.messages[]`).
 *
 * What does not exist, on purpose: sending. `send` always throws. Real delivery is enabled only in Phase 6 after the
 * credentials above exist, an approved-template flow is built, and the workspace's whatsapp integration is switched
 * to `live` by an administrator. Until then every workspace uses MockChannel.
 */
export class WhatsAppBusinessChannel implements MessagingChannel {
  readonly name = 'whatsapp_business';
  readonly mode = 'live' as const;
  constructor(private readonly config: WhatsAppBusinessConfig | null = null) {}

  async send(): Promise<SendResult> {
    if (!this.config) throw new ChannelError('WhatsApp Business is not configured for this workspace. Messaging stays in demo mode.', 'not_configured');
    throw new ChannelError('Real WhatsApp sending is not enabled in this build.', 'not_enabled');
  }

  verifyWebhook(rawBody: string, headers: Record<string, string | undefined>): boolean {
    if (!this.config) throw new ChannelError('WhatsApp Business is not configured', 'not_configured');
    const header = headers['x-hub-signature-256'] ?? '';
    const expected = Buffer.from(`sha256=${createHmac('sha256', this.config.appSecret).update(rawBody).digest('hex')}`);
    const given = Buffer.from(header);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  parseInbound(payload: unknown): InboundMessage[] {
    const out: InboundMessage[] = [];
    const entries = (payload as { entry?: unknown[] } | null)?.entry ?? [];
    for (const entry of entries) {
      for (const change of (entry as { changes?: unknown[] }).changes ?? []) {
        const value = (change as { value?: { messages?: unknown[]; contacts?: { profile?: { name?: string } }[] } }).value;
        const name = value?.contacts?.[0]?.profile?.name ?? null;
        for (const m of value?.messages ?? []) {
          const msg = m as { from?: string; id?: string; timestamp?: string; type?: string; text?: { body?: string } };
          if (msg.type !== 'text' || !msg.text?.body || !msg.from || !msg.id) continue; // media and other types are not handled yet
          out.push({ from: `+${msg.from.replace(/^\+/, '')}`, fromName: name, text: msg.text.body, providerMessageId: msg.id, receivedAt: new Date(Number(msg.timestamp ?? 0) * 1000) });
        }
      }
    }
    return out;
  }
}

// ---- registry ---------------------------------------------------------------

/**
 * Chooses the channel for a workspace. In this build the answer is always the mock: the live adapter is returned
 * only when a workspace's integration is marked `live`, and it then refuses to send (see above), which surfaces as a
 * clear error instead of a silent fake send.
 */
export class ChannelRegistry {
  readonly mock: MockChannel;
  constructor(mock: MockChannel = new MockChannel()) { this.mock = mock; }
  forMode(integrationMode: string | undefined): MessagingChannel {
    return integrationMode === 'live' ? new WhatsAppBusinessChannel(null) : this.mock;
  }
}
