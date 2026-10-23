import { describe, expect, it } from 'vitest';
import {
  MockGroundedDraftProvider, extractAmounts, ungroundedAmounts, type CatalogueProduct, type DraftContext,
} from '../src/adapters/replyDraft.js';

const catalogue: CatalogueProduct[] = [
  { id: 'p-lamp', sku: 'NX-LED-001', name: 'Rechargeable LED Desk Lamp', category: 'Home office', description: null, priceAed: 79, status: 'approved' },
  { id: 'p-bottle', sku: 'NX-BTL-002', name: 'Insulated Steel Water Bottle 750ml', category: 'Lifestyle', description: 'Keeps drinks cold for 24 hours.', priceAed: 69, status: 'approved' },
  { id: 'p-massager', sku: 'NX-MSG-003', name: 'Neck and Shoulder Massager', category: 'Wellness', description: null, priceAed: 189.5, status: 'researching' },
  { id: 'p-camera', sku: 'NX-CAM-005', name: 'Mini Dash Camera', category: 'Auto', description: null, priceAed: 149, status: 'approved' },
];
const prices = catalogue.map((p) => p.priceAed);
const provider = new MockGroundedDraftProvider();

const ctx = (...inbound: string[]): DraftContext => ({
  businessName: 'Nexa Demo Store', customerName: 'Sara Ahmed', productInterestId: null, catalogue,
  messages: inbound.map((body) => ({ direction: 'inbound' as const, body })),
});

describe('price and product answers are grounded in the catalogue', () => {
  it('quotes the exact catalogue price for the product asked about', async () => {
    const d = await provider.draft(ctx('How much is the LED desk lamp?'));
    expect(d.intent).toBe('price');
    expect(d.text).toContain('AED 79.00');
    expect(d.text).toContain('Rechargeable LED Desk Lamp');
    expect(d.requiresHuman).toBe(false);
    expect(d.grounding).toContainEqual(expect.objectContaining({ type: 'product_price', sku: 'NX-LED-001', value: 79, source: expect.stringContaining('selling_price_aed') }));
  });

  it('keeps two decimals and matches by SKU', async () => {
    const d = await provider.draft(ctx('price for NX-MSG-003 please'));
    expect(d.text).toContain('AED 189.50');
  });

  it('every amount in every draft is a catalogue price, for a wide range of customer messages', async () => {
    const messages = [
      'How much is the lamp?', 'price of the camera', 'What does the bottle cost?', 'tell me about the massager', 'hi', 'hello, do you sell cameras?',
      'thanks!', 'how much is it', 'prices please', 'I want the water bottle', 'dash camera', 'what is the price of the desk lamp in AED',
      'can I get the lamp for 50 AED?', 'is the bottle 20 AED?', 'I saw the camera for $99', 'what products do you offer?', '👍',
    ];
    for (const m of messages) {
      const d = await provider.draft(ctx(m));
      const { amounts, foreignCurrency } = ungroundedAmounts(d.text, prices);
      expect(amounts, `"${m}" -> ${d.text}`).toEqual([]);
      expect(foreignCurrency, m).toBe(false);
    }
  });

  it('does not echo a price the customer proposes', async () => {
    const d = await provider.draft(ctx('Can I get the lamp for 50 AED?'));
    expect(d.text).not.toContain('50');
  });

  it('every product name and price in the text appears in the grounding facts', async () => {
    const d = await provider.draft(ctx('how much is the bottle and the camera'));
    for (const p of catalogue.filter((c) => d.text.includes(c.name))) {
      expect(d.grounding.some((g) => g.type === 'product_name' && g.productId === p.id), p.name).toBe(true);
      expect(d.grounding.some((g) => g.type === 'product_price' && g.productId === p.id && g.value === p.priceAed), p.name).toBe(true);
    }
    const mentioned = extractAmounts(d.text).aed;
    for (const a of mentioned) expect(d.grounding.some((g) => g.type === 'product_price' && g.value === a)).toBe(true);
  });

  it('uses the description only when one exists, and says nothing invented otherwise', async () => {
    const withDesc = await provider.draft(ctx('tell me about the water bottle'));
    expect(withDesc.text).toContain('Keeps drinks cold for 24 hours.');
    expect(withDesc.grounding.some((g) => g.type === 'product_description')).toBe(true);
    const without = await provider.draft(ctx('tell me about the dash camera'));
    expect(without.flags).toContain('no_description_on_file');
    expect(without.text).not.toMatch(/waterproof|warranty|battery|resolution|1080|4k|night vision/i);
  });

  it('resolves "it" from earlier messages in the conversation', async () => {
    const d = await provider.draft(ctx('I am interested in the desk lamp', 'how much is it?'));
    expect(d.text).toContain('AED 79.00');
  });

  it('lists matching products with their prices when the request is ambiguous', async () => {
    const d = await provider.draft(ctx('how much is the water bottle or the dash camera'));
    expect(d.text).toContain('AED 69.00');
    expect(d.text).toContain('AED 149.00');
    expect(d.flags).toContain('multiple_products_matched');
  });

  it('shows names only, no prices, when it cannot tell which product is meant', async () => {
    const d = await provider.draft(ctx('how much does it cost?'));
    expect(d.intent).toBe('price');
    expect(d.flags).toContain('product_not_identified');
    expect(extractAmounts(d.text).aed).toEqual([]);
    expect(d.text).toContain('Mini Dash Camera');
  });

  it('warns the reviewer when a product is not yet approved for sale', async () => {
    const d = await provider.draft(ctx('price of the massager'));
    expect(d.flags).toContain('product_not_yet_approved:NX-MSG-003');
  });

  it('never states VAT excluded prices: the wording says VAT is included', async () => {
    expect((await provider.draft(ctx('lamp price'))).text).toContain('VAT included');
  });

  it('is deterministic', async () => {
    expect(await provider.draft(ctx('how much is the lamp?'))).toEqual(await provider.draft(ctx('how much is the lamp?')));
  });
});

describe('topics the system has no data for are handed to a person', () => {
  const cases: [string, string][] = [
    ['Is the lamp in stock?', 'handoff_stock'],
    ['do you have the camera available', 'handoff_stock'],
    ['When will my order arrive?', 'handoff_delivery'],
    ['how long is shipping to Abu Dhabi', 'handoff_delivery'],
    ['Can you give me a discount on the lamp?', 'handoff_discount'],
    ['best price for the camera? I can negotiate', 'handoff_discount'],
    ['I want a refund, the bottle is damaged', 'handoff_complaint'],
    ['what is the warranty on the lamp', 'handoff_complaint'],
    ['can I pay cash on delivery', 'handoff_delivery'],
    ['do you accept tabby', 'handoff_payment'],
    ['I need 200 units wholesale', 'handoff_bulk'],
  ];
  for (const [message, intent] of cases) {
    it(`"${message}" -> ${intent}`, async () => {
      const d = await provider.draft(ctx(message));
      expect(d.intent).toBe(intent);
      expect(d.requiresHuman).toBe(true);
      expect(d.handoffReason).toBeTruthy();
      expect(d.grounding).toEqual([]);
      expect(extractAmounts(d.text).aed).toEqual([]);
      expect(d.text).not.toMatch(/in stock|will arrive|days|discount|guarantee|refund approved/i);
    });
  }

  it('hands over messages in scripts it cannot read (Arabic) instead of guessing', async () => {
    const d = await provider.draft(ctx('كم سعر المصباح؟'));
    expect(d.intent).toBe('handoff_language');
    expect(d.requiresHuman).toBe(true);
    expect(d.flags).toContain('language_not_supported');
  });

  it('hands over what it does not understand', async () => {
    const d = await provider.draft(ctx('asdf qwerty zzz'));
    expect(d.intent).toBe('unclear');
    expect(d.requiresHuman).toBe(true);
  });

  it('answers greetings and thanks without any product facts or numbers', async () => {
    const g = await provider.draft(ctx('Hello'));
    expect(g.intent).toBe('greeting');
    expect(g.text).toContain('Nexa Demo Store');
    expect(extractAmounts(g.text).aed).toEqual([]);
    const t = await provider.draft(ctx('thank you!'));
    expect(t.intent).toBe('thanks');
    expect(t.grounding).toEqual([]);
  });
});

describe('amount checking helpers', () => {
  it('extracts AED amounts in common spellings and flags foreign currency', () => {
    expect(extractAmounts('AED 79').aed).toEqual([79]);
    expect(extractAmounts('Dhs 79.00 and 69 AED and 1,299 dirhams').aed.sort((a, b) => a - b)).toEqual([69, 79, 1299]);
    expect(extractAmounts('it is $79').foreign).toBe(true);
    expect(extractAmounts('79 USD').foreign).toBe(true);
    expect(extractAmounts('no money here, call 0501234567').aed).toEqual([]);
  });
  it('reports only amounts that are not allowed prices', () => {
    expect(ungroundedAmounts('The lamp is AED 79.00 and the bottle AED 60', [79, 69])).toEqual({ amounts: [60], foreignCurrency: false });
    expect(ungroundedAmounts('AED 79.004', [79])).toEqual({ amounts: [], foreignCurrency: false });
    expect(ungroundedAmounts('AED 79.02', [79]).amounts).toEqual([79.02]);
  });
});
