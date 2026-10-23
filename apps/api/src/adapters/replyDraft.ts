/**
 * Reply drafting. A draft is a PROPOSAL for a human to read, edit and approve. It is never sent automatically.
 *
 * Grounding rules (enforced structurally and by tests):
 *  - The provider only receives catalogue facts (name, sku, category, description, selling price incl. VAT, status).
 *    It is never given costs, margins, suppliers or scores, so it cannot leak them.
 *  - Every product name and every price in a draft is recorded in `grounding` with the database field it came from.
 *  - If the system has no data for a question (stock, delivery times, discounts, warranty, orders), the draft says
 *    nothing about it and hands the conversation to a person instead of guessing.
 */
export interface CatalogueProduct {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  description: string | null;
  /** Selling price in AED including VAT, straight from products.selling_price_aed. */
  priceAed: number;
  status: string;
}

export interface DraftContext {
  businessName: string;
  customerName: string;
  /** Oldest first. */
  messages: { direction: 'inbound' | 'outbound'; body: string }[];
  productInterestId: string | null;
  catalogue: CatalogueProduct[];
}

export type DraftIntent =
  | 'greeting' | 'thanks' | 'price' | 'product_info'
  | 'handoff_complaint' | 'handoff_discount' | 'handoff_stock' | 'handoff_delivery' | 'handoff_payment' | 'handoff_bulk' | 'handoff_language'
  | 'unclear';

export interface GroundingFact {
  type: 'product_name' | 'product_price' | 'product_category' | 'product_description' | 'business_name';
  productId: string | null;
  sku: string | null;
  value: string | number;
  /** Where the value came from, for the reviewer. */
  source: string;
}

export interface DraftResult {
  provider: string;
  text: string;
  intent: DraftIntent;
  grounding: GroundingFact[];
  /** Notes for the human reviewer. Never part of the customer message. */
  flags: string[];
  requiresHuman: boolean;
  handoffReason: string | null;
}

export interface ReplyDraftProvider {
  readonly name: string;
  draft(context: DraftContext): Promise<DraftResult>;
}

export const formatAed = (n: number): string => `AED ${n.toFixed(2)}`;

// ---- amount checking (used when a message is sent) ----------------------------------

const AMOUNT_PATTERNS = [
  /(?:AED|Dhs?\.?|dirhams?)\s*([\d][\d,]*(?:\.\d+)?)/gi,
  /([\d][\d,]*(?:\.\d+)?)\s*(?:AED|Dhs?\b|dirhams?)/gi,
];
const FOREIGN_AMOUNT = /(?:USD|EUR|GBP|\$|€|£)\s*[\d]|[\d]\s*(?:USD|EUR|GBP)\b/i;

/** Money amounts written in a message. Foreign-currency amounts are reported as `foreign` because we only sell in AED. */
export function extractAmounts(text: string): { aed: number[]; foreign: boolean } {
  const aed: number[] = [];
  for (const re of AMOUNT_PATTERNS) {
    for (const m of text.matchAll(re)) aed.push(Number(m[1]!.replace(/,/g, '')));
  }
  return { aed, foreign: FOREIGN_AMOUNT.test(text) };
}

/** AED amounts in the text that are not one of the allowed catalogue prices. */
export function ungroundedAmounts(text: string, allowedPrices: number[]): { amounts: number[]; foreignCurrency: boolean } {
  const { aed, foreign } = extractAmounts(text);
  const bad = aed.filter((a) => !allowedPrices.some((p) => Math.abs(p - a) < 0.005));
  return { amounts: [...new Set(bad)], foreignCurrency: foreign };
}

// ---- the mock provider -------------------------------------------------------------

const STOPWORDS = new Set(['this', 'that', 'what', 'with', 'have', 'does', 'much', 'price', 'cost', 'about', 'tell', 'your', 'from', 'there', 'would', 'like', 'want', 'need', 'please', 'hello', 'thanks', 'thank', 'info', 'details', 'available', 'stock', 'deliver', 'delivery', 'shipping']);

const has = (text: string, words: string[]) => words.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(text));

const RULES: { intent: DraftIntent; reason: string; words: string[] }[] = [
  { intent: 'handoff_complaint', reason: 'Complaint, refund, return or warranty question: needs a person', words: ['refund', 'return', 'exchange', 'damaged', 'broken', 'defective', 'faulty', 'complaint', 'complain', 'warranty', 'guarantee', 'cancel', 'lawyer', 'police', 'scam', 'fraud', 'angry', 'terrible', 'worst', 'not working'] },
  { intent: 'handoff_discount', reason: 'Customer asks for a discount or negotiation: no pricing authority in drafts', words: ['discount', 'cheaper', 'negotiate', 'bargain', 'best price', 'lower price', 'coupon', 'promo'] },
  { intent: 'handoff_bulk', reason: 'Bulk, wholesale or corporate request: needs a person', words: ['bulk', 'wholesale', 'corporate', 'quantity', 'resell', 'distributor'] },
  { intent: 'handoff_delivery', reason: 'Delivery, tracking or order status: the system holds no delivery or order data yet', words: ['delivery', 'deliver', 'shipping', 'ship', 'arrive', 'tracking', 'track', 'where is my order', 'order status', 'my order', 'courier'] },
  { intent: 'handoff_stock', reason: 'Stock availability: the system holds no stock data yet', words: ['in stock', 'available', 'availability', 'stock', 'sold out', 'left'] },
  { intent: 'handoff_payment', reason: 'Payment method question: not available in the catalogue', words: ['cod', 'cash on delivery', 'payment', 'pay', 'installment', 'instalment', 'tabby', 'tamara', 'card', 'bank transfer', 'invoice'] },
];

const PRICE_WORDS = ['price', 'prices', 'cost', 'how much', 'pricing', 'aed', 'dirham', 'dirhams', 'dhs', 'rate'];
const INFO_WORDS = ['tell me', 'details', 'detail', 'about', 'describe', 'info', 'information', 'features', 'specs', 'what is', 'interested'];
const GREETING_WORDS = ['hi', 'hello', 'hey', 'salam', 'salaam', 'assalamualaikum', 'good morning', 'good evening', 'good afternoon'];
const THANKS_WORDS = ['thanks', 'thank you', 'thx', 'shukran', 'great', 'perfect', 'ok thanks'];

function tokens(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter((t) => t.length >= 4 && !STOPWORDS.has(t));
}

function score(product: CatalogueProduct, recent: string, latest: string): number {
  let s = 0;
  const hay = ` ${recent.toLowerCase()} `;
  if (hay.includes(product.sku.toLowerCase())) s += 10;
  if (hay.includes(product.name.toLowerCase())) s += 8;
  const nameTokens = new Set([...tokens(product.name), ...tokens(product.category ?? '')]);
  const latestTokens = new Set(tokens(latest));
  for (const t of tokens(recent)) if (nameTokens.has(t)) s += latestTokens.has(t) ? 3 : 2; // the latest message counts a little more
  return s;
}

// Code-point ranges of scripts this provider cannot read reliably: Arabic and Urdu, Cyrillic, Devanagari, CJK.
const UNSUPPORTED_SCRIPTS: readonly (readonly [number, number])[] = [[0x0600, 0x06ff], [0x0750, 0x077f], [0x0400, 0x04ff], [0x0900, 0x097f], [0x4e00, 0x9fff]];
const usesUnsupportedScript = (text: string): boolean =>
  [...text].some((ch) => { const c = ch.codePointAt(0)!; return UNSUPPORTED_SCRIPTS.some(([from, to]) => c >= from && c <= to); });

export class MockGroundedDraftProvider implements ReplyDraftProvider {
  readonly name = 'mock-grounded-v1';

  async draft(ctx: DraftContext): Promise<DraftResult> {
    const inbound = ctx.messages.filter((m) => m.direction === 'inbound');
    const latest = inbound.at(-1)?.body ?? '';
    const recent = inbound.slice(-4).map((m) => m.body).join(' \n ');
    const first = ctx.customerName.trim().split(/\s+/)[0] || 'there';
    const flags: string[] = [];
    const result = (r: Omit<DraftResult, 'provider' | 'flags'> & { flags?: string[] }): DraftResult => ({ provider: this.name, ...r, flags: [...flags, ...(r.flags ?? [])] });
    const base = { grounding: [] as GroundingFact[], requiresHuman: false, handoffReason: null as string | null };
    const holding = (intent: DraftIntent, reason: string): DraftResult => result({
      ...base, intent, requiresHuman: true, handoffReason: reason,
      text: `Thanks ${first}, I have asked a team member to look at this personally and they will reply to you here.`,
    });

    // 1. Scripts this provider cannot read reliably (Arabic and Urdu, Cyrillic, Devanagari, CJK) go to a person.
    //    Emoji and Latin text are fine.
    if (usesUnsupportedScript(latest)) {
      flags.push('language_not_supported');
      return holding('handoff_language', 'The message is not in a language this draft provider supports');
    }

    // 2. Topics we hold no authoritative data for go to a person, before any product matching.
    for (const rule of RULES) {
      if (has(latest, rule.words)) return holding(rule.intent, rule.reason);
    }

    // 3. Product matching against the real catalogue only.
    const scored = ctx.catalogue.map((p) => ({ p, s: score(p, recent, latest) })).filter((x) => x.s >= 2).sort((a, b) => b.s - a.s);
    let matches: CatalogueProduct[] = [];
    if (scored.length) {
      const top = scored[0]!.s;
      matches = scored.filter((x) => x.s === top).map((x) => x.p);
      if (matches.length === 1 && scored[1] && scored[1].s >= top - 1) matches = [scored[0]!.p, scored[1]!.p]; // a near tie is treated as ambiguous
    } else if (ctx.productInterestId) {
      const interest = ctx.catalogue.find((p) => p.id === ctx.productInterestId);
      if (interest) { matches = [interest]; flags.push('product_taken_from_lead_interest'); }
    }
    if (matches.length > 1) flags.push('multiple_products_matched');
    for (const m of matches) if (m.status === 'idea' || m.status === 'researching') flags.push(`product_not_yet_approved:${m.sku}`);

    const priceFact = (p: CatalogueProduct): GroundingFact => ({ type: 'product_price', productId: p.id, sku: p.sku, value: p.priceAed, source: 'products.selling_price_aed (incl. VAT)' });
    const nameFact = (p: CatalogueProduct): GroundingFact => ({ type: 'product_name', productId: p.id, sku: p.sku, value: p.name, source: 'products.name' });

    const asksPrice = has(latest, PRICE_WORDS) || has(recent, ['how much']);
    const asksInfo = has(latest, INFO_WORDS);

    if (matches.length === 1 && !(has(latest, THANKS_WORDS) && !asksPrice && !asksInfo)) {
      const p = matches[0]!;
      const grounding = [nameFact(p), priceFact(p)];
      let text: string;
      if (asksInfo && !asksPrice) {
        const parts = [`The ${p.name}`];
        if (p.category) { parts[0] += ` is in our ${p.category} range`; grounding.push({ type: 'product_category', productId: p.id, sku: p.sku, value: p.category, source: 'products.category' }); }
        text = `${parts[0]} and costs ${formatAed(p.priceAed)} (VAT included).`;
        if (p.description) { text += ` ${p.description}`; grounding.push({ type: 'product_description', productId: p.id, sku: p.sku, value: p.description, source: 'products.description' }); }
        else flags.push('no_description_on_file');
      } else {
        text = `Hi ${first}, the ${p.name} is ${formatAed(p.priceAed)} (VAT included).`;
      }
      text += ' If you would like to go ahead, tell me and a team member will confirm the order details with you.';
      return result({ ...base, intent: asksPrice ? 'price' : 'product_info', text, grounding });
    }

    if (matches.length > 1) {
      const list = matches.slice(0, 3);
      const grounding = list.flatMap((p) => [nameFact(p), priceFact(p)]);
      const lines = list.map((p) => `- ${p.name}: ${formatAed(p.priceAed)} (VAT included)`).join('\n');
      return result({ ...base, intent: asksPrice ? 'price' : 'product_info', grounding,
        text: `Hi ${first}, here are the products that match:\n${lines}\nWhich one would you like to know more about?` });
    }

    if (has(latest, THANKS_WORDS) && !asksPrice) {
      return result({ ...base, intent: 'thanks', text: `You are welcome, ${first}! Message us here any time.` });
    }

    if (has(latest, GREETING_WORDS) && !asksPrice) {
      return result({ ...base, intent: 'greeting',
        grounding: [{ type: 'business_name', productId: null, sku: null, value: ctx.businessName, source: 'workspaces.name' }],
        text: `Hi ${first}, thanks for contacting ${ctx.businessName}. Which product can I help you with?` });
    }

    if (asksPrice || asksInfo) {
      const names = ctx.catalogue.slice(0, 5);
      return result({ ...base, intent: asksPrice ? 'price' : 'product_info', grounding: names.map(nameFact), flags: ['product_not_identified'],
        text: names.length
          ? `Hi ${first}, which product are you asking about? We currently offer: ${names.map((p) => p.name).join(', ')}.`
          : `Hi ${first}, which product are you asking about?` });
    }

    flags.push('request_not_understood');
    return holding('unclear', 'The request could not be matched to a product or a known question');
  }
}
