import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ChannelError, ChannelRegistry, MockChannel, WhatsAppBusinessChannel, WHATSAPP_REQUIRED_CREDENTIALS,
} from '../src/adapters/messagingChannel.js';
import { sendGuard } from '../src/services/inbox.js';

describe('MockChannel (demo mode)', () => {
  it('accepts messages as simulated, never as sent, and records them only in memory', async () => {
    const ch = new MockChannel();
    const r = await ch.send({ conversationId: 'c1', to: '+971501234567', text: 'hello', idempotencyKey: 'k1' });
    expect(r.delivery).toBe('simulated');
    expect(r.providerMessageId).toMatch(/^mock-/);
    expect(ch.mode).toBe('mock');
    expect(ch.outbox).toHaveLength(1);
  });

  it('ignores a repeated send with the same idempotency key', async () => {
    const ch = new MockChannel();
    const a = await ch.send({ conversationId: 'c1', to: '+971501234567', text: 'hello', idempotencyKey: 'same' });
    const b = await ch.send({ conversationId: 'c1', to: '+971501234567', text: 'hello', idempotencyKey: 'same' });
    expect(b).toEqual(a);
    expect(ch.outbox).toHaveLength(1);
  });

  it('can simulate an outage', async () => {
    const ch = new MockChannel();
    ch.failNext = true;
    await expect(ch.send({ conversationId: 'c', to: 'x', text: 't', idempotencyKey: 'k' })).rejects.toMatchObject({ code: 'send_failed' });
    await expect(ch.send({ conversationId: 'c', to: 'x', text: 't', idempotencyKey: 'k' })).resolves.toBeDefined();
  });
});

describe('WhatsAppBusinessChannel (future official adapter)', () => {
  const config = { phoneNumberId: '123', accessToken: 'token', appSecret: 'app-secret' };

  it('cannot send without configuration, and cannot send even with it in this build', async () => {
    await expect(new WhatsAppBusinessChannel(null).send()).rejects.toMatchObject({ code: 'not_configured' });
    await expect(new WhatsAppBusinessChannel(config).send()).rejects.toMatchObject({ code: 'not_enabled' });
    expect(new WhatsAppBusinessChannel(config).mode).toBe('live');
  });

  it('verifies the X-Hub-Signature-256 of a webhook body', () => {
    const ch = new WhatsAppBusinessChannel(config);
    const body = JSON.stringify({ entry: [] });
    const good = `sha256=${createHmac('sha256', 'app-secret').update(body).digest('hex')}`;
    expect(ch.verifyWebhook(body, { 'x-hub-signature-256': good })).toBe(true);
    expect(ch.verifyWebhook(body + ' ', { 'x-hub-signature-256': good })).toBe(false);
    expect(ch.verifyWebhook(body, { 'x-hub-signature-256': 'sha256=deadbeef' })).toBe(false);
    expect(ch.verifyWebhook(body, {})).toBe(false);
    expect(() => new WhatsAppBusinessChannel(null).verifyWebhook(body, {})).toThrow(ChannelError);
  });

  it('parses text messages from the documented webhook shape and skips everything else', () => {
    const payload = {
      entry: [{ changes: [{ value: {
        contacts: [{ profile: { name: 'Sara' } }],
        messages: [
          { from: '971501234567', id: 'wamid.1', timestamp: '1760000000', type: 'text', text: { body: 'How much is the lamp?' } },
          { from: '971501234567', id: 'wamid.2', timestamp: '1760000001', type: 'image' },
          { from: '971501234567', id: 'wamid.3', timestamp: '1760000002', type: 'text', text: {} },
        ],
      } }] }],
    };
    const out = new WhatsAppBusinessChannel(config).parseInbound(payload);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ from: '+971501234567', fromName: 'Sara', text: 'How much is the lamp?', providerMessageId: 'wamid.1' });
    expect(new WhatsAppBusinessChannel(config).parseInbound(null)).toEqual([]);
    expect(new WhatsAppBusinessChannel(config).parseInbound({ entry: [{}] })).toEqual([]);
  });

  it('documents what is needed to go live', () => {
    expect(WHATSAPP_REQUIRED_CREDENTIALS.join(' ')).toMatch(/Business Verification/);
    expect(WHATSAPP_REQUIRED_CREDENTIALS.join(' ')).toMatch(/not a personal WhatsApp/);
  });
});

describe('ChannelRegistry', () => {
  it('uses the mock for demo workspaces and the (refusing) live adapter only when marked live', () => {
    const reg = new ChannelRegistry();
    expect(reg.forMode('mock')).toBe(reg.mock);
    expect(reg.forMode(undefined)).toBe(reg.mock);
    expect(reg.forMode('disabled')).toBe(reg.mock);
    expect(reg.forMode('live').name).toBe('whatsapp_business');
  });
});

describe('sendGuard (consent-aware sending rule)', () => {
  const now = new Date('2026-10-22T12:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

  it('never allows a customer who opted out', () => {
    expect(sendGuard('withdrawn', hoursAgo(1), now)).toMatchObject({ allowed: false, code: 'consent_withdrawn' });
  });
  it('allows a reply within 24 hours of the customer\'s message without recorded consent', () => {
    for (const c of ['unknown', 'requested', null]) expect(sendGuard(c, hoursAgo(23), now).allowed).toBe(true);
  });
  it('blocks business-started messages without consent', () => {
    for (const c of ['unknown', 'requested', null]) {
      expect(sendGuard(c, hoursAgo(25), now)).toMatchObject({ allowed: false, code: 'outside_service_window' });
      expect(sendGuard(c, null, now)).toMatchObject({ allowed: false, code: 'outside_service_window' });
    }
  });
  it('allows any time when consent is granted', () => {
    expect(sendGuard('granted', hoursAgo(500), now).allowed).toBe(true);
    expect(sendGuard('granted', null, now).allowed).toBe(true);
  });
});
