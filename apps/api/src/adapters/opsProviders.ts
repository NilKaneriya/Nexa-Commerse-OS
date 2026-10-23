import { randomUUID } from 'node:crypto';

/**
 * Boundaries to the outside world for orders and operations. The services only ever talk to these interfaces.
 *
 *   CarrierProvider   books a shipment and returns a tracking reference.
 *   PaymentProvider   instructs a refund.
 *   StoreProvider     imports orders from an online store.
 *
 * Each has a MOCK (demo mode: nothing real happens, results are 'simulated') and a LIVE adapter that FAILS CLOSED:
 * with no credentials it reports "not configured", and even with credentials it refuses ("not enabled") because the real
 * calls are not implemented in this build. No code path can return a live success, so a live result can never be faked.
 */

export type Delivery = 'simulated' | 'live';

export class ProviderError extends Error {
  constructor(message: string, public readonly code: 'not_configured' | 'not_enabled' | 'rejected' | 'unavailable') { super(message); }
}

// ---- credentials the live adapters would need (names only; values are never shown) ---------------------------------------

export interface LiveProviderConfig { carrierApiKey?: string; carrierAccount?: string; paymentSecretKey?: string; storeUrl?: string; storeAccessToken?: string }

export const OPS_REQUIRED_CREDENTIALS = {
  carrier: [
    { key: 'carrierApiKey', env: 'CARRIER_API_KEY', what: 'API key from your shipping carrier or aggregator contract' },
    { key: 'carrierAccount', env: 'CARRIER_ACCOUNT', what: 'Your account number with that carrier' },
  ],
  payment: [
    { key: 'paymentSecretKey', env: 'PAYMENT_SECRET_KEY', what: 'Secret API key from your payment provider (refunds permission)' },
  ],
  store: [
    { key: 'storeUrl', env: 'STORE_URL', what: 'Base URL of your online store' },
    { key: 'storeAccessToken', env: 'STORE_ACCESS_TOKEN', what: 'Admin API access token of that store (orders read scope)' },
  ],
} as const satisfies Record<string, { key: keyof LiveProviderConfig; env: string; what: string }[]>;

export type ProviderKind = keyof typeof OPS_REQUIRED_CREDENTIALS;

export function missingCredentials(kind: ProviderKind, config: LiveProviderConfig | null): string[] {
  return OPS_REQUIRED_CREDENTIALS[kind].filter((c) => !config?.[c.key]).map((c) => c.env);
}

function refuse(kind: ProviderKind, label: string, config: LiveProviderConfig | null): never {
  const missing = missingCredentials(kind, config);
  if (missing.length > 0) throw new ProviderError(`${label} is not configured. Missing: ${missing.join(', ')}. This stays in demo mode.`, 'not_configured');
  throw new ProviderError(`${label} is not enabled in this build. Nothing was sent.`, 'not_enabled');
}

// ---- carrier ---------------------------------------------------------------------------------------------------------

export interface ShipmentBooking {
  orderId: string;
  orderNumber: string;
  recipientName: string;
  recipientPhone: string;
  address: string;
  emirate: string;
  parcels: { name: string; quantity: number }[];
  codAmountAed: number | null;
  /** Same key means the same booking: a repeat must return the same tracking number, never a second shipment. */
  idempotencyKey: string;
}
export interface ShipmentBooked { carrier: string; trackingNumber: string; carrierRef: string; expectedDeliveryDays: number; delivery: Delivery }

export interface CarrierProvider {
  readonly name: string;
  readonly mode: 'mock' | 'live';
  bookShipment(request: ShipmentBooking): Promise<ShipmentBooked>;
}

export class MockCarrier implements CarrierProvider {
  readonly name = 'mock';
  readonly mode = 'mock' as const;
  /** What the app asked this carrier to do, in this process only. Nothing leaves the computer. */
  readonly calls: { key: string; orderId: string }[] = [];
  failNext = false;
  private readonly booked = new Map<string, ShipmentBooked>();

  async bookShipment(r: ShipmentBooking): Promise<ShipmentBooked> {
    if (this.failNext) { this.failNext = false; throw new ProviderError('Simulated carrier outage', 'unavailable'); }
    const previous = this.booked.get(r.idempotencyKey);
    if (previous) return previous;
    const result: ShipmentBooked = {
      carrier: 'mock', trackingNumber: `MOCK-${randomUUID().slice(0, 8).toUpperCase()}`, carrierRef: `mock-booking-${randomUUID()}`,
      expectedDeliveryDays: 3, delivery: 'simulated',
    };
    this.booked.set(r.idempotencyKey, result);
    this.calls.push({ key: r.idempotencyKey, orderId: r.orderId });
    return result;
  }
}

export class LiveCarrier implements CarrierProvider {
  readonly name = 'carrier';
  readonly mode = 'live' as const;
  constructor(private readonly config: LiveProviderConfig | null = null) {}
  async bookShipment(_request: ShipmentBooking): Promise<ShipmentBooked> { return refuse('carrier', 'The shipping carrier', this.config); }
  toJSON() { return { name: this.name, mode: this.mode, configured: missingCredentials('carrier', this.config).length === 0 }; }
}

// ---- payment (refunds only) --------------------------------------------------------------------------------------------

export interface RefundInstruction { returnId: string; orderNumber: string; amountAed: number; idempotencyKey: string }
export interface RefundAccepted { reference: string; delivery: Delivery }

export interface PaymentProvider {
  readonly name: string;
  readonly mode: 'mock' | 'live';
  refund(request: RefundInstruction): Promise<RefundAccepted>;
}

export class MockPayment implements PaymentProvider {
  readonly name = 'mock';
  readonly mode = 'mock' as const;
  readonly calls: { key: string; amountAed: number }[] = [];
  failNext = false;
  private readonly done = new Map<string, RefundAccepted>();

  async refund(r: RefundInstruction): Promise<RefundAccepted> {
    if (this.failNext) { this.failNext = false; throw new ProviderError('Simulated payment provider outage', 'unavailable'); }
    const previous = this.done.get(r.idempotencyKey);
    if (previous) return previous;
    const result: RefundAccepted = { reference: `SIMULATED-REFUND-${randomUUID().slice(0, 8).toUpperCase()}`, delivery: 'simulated' };
    this.done.set(r.idempotencyKey, result);
    this.calls.push({ key: r.idempotencyKey, amountAed: r.amountAed });
    return result;
  }
}

export class LivePayment implements PaymentProvider {
  readonly name = 'payment';
  readonly mode = 'live' as const;
  constructor(private readonly config: LiveProviderConfig | null = null) {}
  async refund(_request: RefundInstruction): Promise<RefundAccepted> { return refuse('payment', 'The payment provider', this.config); }
  toJSON() { return { name: this.name, mode: this.mode, configured: missingCredentials('payment', this.config).length === 0 }; }
}

// ---- store (order import) --------------------------------------------------------------------------------------------

export interface ImportedOrder {
  externalId: string;
  customerName: string;
  customerPhone: string;
  address: string;
  emirate: string;
  /** Matched by SKU against this workspace's catalogue. */
  lines: { sku: string; quantity: number }[];
  deliveryChargeAed: number;
  paymentMethod: 'cod' | 'card';
}

export interface StoreProvider {
  readonly name: string;
  readonly mode: 'mock' | 'live';
  fetchNewOrders(): Promise<ImportedOrder[]>;
}

/** Produces a fixed set of sample orders. Nothing is read from any real store. */
export class MockStore implements StoreProvider {
  readonly name = 'mock';
  readonly mode = 'mock' as const;
  failNext = false;
  constructor(private readonly samples: ImportedOrder[] = DEMO_STORE_ORDERS) {}
  async fetchNewOrders(): Promise<ImportedOrder[]> {
    if (this.failNext) { this.failNext = false; throw new ProviderError('Simulated store outage', 'unavailable'); }
    return this.samples;
  }
}

export const DEMO_STORE_ORDERS: ImportedOrder[] = [
  { externalId: 'DEMO-STORE-9001', customerName: 'Mariam Al Hosani (demo)', customerPhone: '+971 50 700 9001', address: 'Villa 12, Al Wasl Road, Jumeirah 1', emirate: 'Dubai', lines: [{ sku: 'NX-LED-001', quantity: 1 }], deliveryChargeAed: 15, paymentMethod: 'cod' },
  { externalId: 'DEMO-STORE-9002', customerName: 'Rashid Khan (demo)', customerPhone: '+971 55 700 9002', address: 'Tower B, Apt 1204, Al Majaz, Sharjah', emirate: 'Sharjah', lines: [{ sku: 'NX-BTL-002', quantity: 2 }], deliveryChargeAed: 15, paymentMethod: 'card' },
];

export class LiveStore implements StoreProvider {
  readonly name = 'store';
  readonly mode = 'live' as const;
  constructor(private readonly config: LiveProviderConfig | null = null) {}
  async fetchNewOrders(): Promise<ImportedOrder[]> { return refuse('store', 'The online store connection', this.config); }
  toJSON() { return { name: this.name, mode: this.mode, configured: missingCredentials('store', this.config).length === 0 }; }
}

// ---- registry ---------------------------------------------------------------------------------------------------------

/** Mock unless the workspace's integration is marked `live`, in which case the refusing adapter is returned. */
export class OpsProviderRegistry {
  constructor(
    public readonly carrierMock: MockCarrier = new MockCarrier(),
    public readonly paymentMock: MockPayment = new MockPayment(),
    public readonly storeMock: MockStore = new MockStore(),
    private readonly config: LiveProviderConfig | null = null,
  ) {}
  carrier(mode: string | undefined): CarrierProvider { return mode === 'live' ? new LiveCarrier(this.config) : this.carrierMock; }
  payment(mode: string | undefined): PaymentProvider { return mode === 'live' ? new LivePayment(this.config) : this.paymentMock; }
  store(mode: string | undefined): StoreProvider { return mode === 'live' ? new LiveStore(this.config) : this.storeMock; }
  required() {
    return Object.fromEntries((Object.keys(OPS_REQUIRED_CREDENTIALS) as ProviderKind[]).map((k) => [k, {
      missing: missingCredentials(k, this.config), required: OPS_REQUIRED_CREDENTIALS[k].map(({ env, what }) => ({ env, what })),
    }])) as Record<ProviderKind, { missing: string[]; required: { env: string; what: string }[] }>;
  }
}
