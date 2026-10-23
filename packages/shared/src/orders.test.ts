import { describe, expect, it } from 'vitest';
import {
  DIRECT_TRANSITION_TARGETS, ORDER_STATUSES, ORDER_TRANSITIONS, OrderCalcError, RESERVED_STATUSES, complaintPatch, computeOrderTotals, inventoryAdjustInput, orderInput, returnInput,
} from './orders.js';

describe('computeOrderTotals', () => {
  it('adds lines, subtracts the discount and adds delivery, exactly', () => {
    const t = computeOrderTotals([{ unitPriceAed: 79, quantity: 2 }, { unitPriceAed: 69.5, quantity: 1 }], 10, 15);
    expect(t).toMatchObject({ subtotalAed: 227.5, discountAed: 10, deliveryChargeAed: 15, totalAed: 232.5 });
    expect(t.lines.map((l) => l.lineTotalAed)).toEqual([158, 69.5]);
    expect(t.vatIncludedAed).toBeCloseTo(11.07, 2); // 5% VAT contained in 232.50
  });

  it('never drifts on awkward decimals (floating point would)', () => {
    expect(computeOrderTotals([{ unitPriceAed: 0.1, quantity: 3 }]).totalAed).toBe(0.3);
    expect(computeOrderTotals([{ unitPriceAed: 19.99, quantity: 3 }], 0.99, 0.01).totalAed).toBe(58.99);
    expect(computeOrderTotals([{ unitPriceAed: 33.33, quantity: 3 }]).subtotalAed).toBe(99.99);
    let sum = 0;
    for (let i = 0; i < 100; i++) sum += computeOrderTotals([{ unitPriceAed: 0.07, quantity: 1 }]).totalAed;
    expect(Math.round(sum * 100)).toBe(700);
  });

  it('allows a free order only through a full discount, and rejects impossible values', () => {
    expect(computeOrderTotals([{ unitPriceAed: 50, quantity: 1 }], 50, 0).totalAed).toBe(0);
    const bad: [string, () => unknown][] = [
      ['no items', () => computeOrderTotals([])],
      ['zero quantity', () => computeOrderTotals([{ unitPriceAed: 5, quantity: 0 }])],
      ['fractional quantity', () => computeOrderTotals([{ unitPriceAed: 5, quantity: 1.5 }])],
      ['huge quantity', () => computeOrderTotals([{ unitPriceAed: 5, quantity: 1001 }])],
      ['zero price', () => computeOrderTotals([{ unitPriceAed: 0, quantity: 1 }])],
      ['negative discount', () => computeOrderTotals([{ unitPriceAed: 5, quantity: 1 }], -1)],
      ['discount above subtotal', () => computeOrderTotals([{ unitPriceAed: 5, quantity: 1 }], 5.01)],
      ['negative delivery', () => computeOrderTotals([{ unitPriceAed: 5, quantity: 1 }], 0, -2)],
      ['NaN price', () => computeOrderTotals([{ unitPriceAed: Number.NaN, quantity: 1 }])],
    ];
    for (const [label, fn] of bad) expect(fn, label).toThrow(OrderCalcError);
  });
});

describe('order lifecycle', () => {
  it('has a rule for every status, and only moves forward through fulfilment', () => {
    expect(Object.keys(ORDER_TRANSITIONS).sort()).toEqual([...ORDER_STATUSES].sort());
    expect(ORDER_TRANSITIONS.draft).toEqual(['confirmed', 'cancelled']);
    expect(ORDER_TRANSITIONS.confirmed).not.toContain('shipped'); // cannot skip processing and packing
    expect(ORDER_TRANSITIONS.processing).not.toContain('delivered');
    expect(ORDER_TRANSITIONS.cancelled).toEqual([]);
    expect(ORDER_TRANSITIONS.returned).toEqual([]);
  });
  it('a shipped or delivered order cannot be cancelled: it must go through a return', () => {
    expect(ORDER_TRANSITIONS.shipped).not.toContain('cancelled');
    expect(ORDER_TRANSITIONS.delivered).toEqual(['return_requested']);
  });
  it('the return states are not reachable through the plain transition endpoint', () => {
    expect(DIRECT_TRANSITION_TARGETS).not.toContain('return_requested');
    expect(DIRECT_TRANSITION_TARGETS).not.toContain('returned');
    expect(DIRECT_TRANSITION_TARGETS).not.toContain('draft');
  });
  it('stock is reserved from confirmation until shipment', () => {
    expect(RESERVED_STATUSES).toEqual(['confirmed', 'processing', 'ready_to_ship']);
  });
});

describe('input validation', () => {
  const base = {
    customerName: 'Sara', customerPhone: '050 111 2233', deliveryAddress: 'Villa 4, Street 9, Jumeirah', deliveryEmirate: 'Dubai',
    items: [{ productId: '3f0c9b52-5a52-4a5e-9a53-0a2f5d0a5d11', quantity: 2 }],
  };
  it('accepts a normal order and applies defaults', () => {
    expect(orderInput.parse(base)).toMatchObject({ discountAed: 0, deliveryChargeAed: 0, paymentMethod: 'cod' });
  });
  it('rejects bad phones, emirates, duplicate products and empty carts', () => {
    expect(orderInput.safeParse({ ...base, customerPhone: 'abc' }).success).toBe(false);
    expect(orderInput.safeParse({ ...base, deliveryEmirate: 'Atlantis' }).success).toBe(false);
    expect(orderInput.safeParse({ ...base, items: [] }).success).toBe(false);
    const id = '3f0c9b52-5a52-4a5e-9a53-0a2f5d0a5d11';
    expect(orderInput.safeParse({ ...base, items: [{ productId: id, quantity: 1 }, { productId: id, quantity: 2 }] }).success).toBe(false);
    expect(orderInput.safeParse({ ...base, items: [{ productId: id, quantity: 0 }] }).success).toBe(false);
    expect(orderInput.safeParse({ ...base, discountAed: -1 }).success).toBe(false);
  });
  it('a client cannot supply a price or a total: those fields are ignored', () => {
    const parsed = orderInput.parse({ ...base, totalAed: 1, items: [{ ...base.items[0], unitPriceAed: 0.01 }] }) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('totalAed');
    expect(parsed.items).toEqual([base.items[0]]);
  });
  it('inventory adjustments need exactly one of delta or setOnHand, and a reason', () => {
    expect(inventoryAdjustInput.safeParse({ delta: 5, reason: 'Delivery from supplier' }).success).toBe(true);
    expect(inventoryAdjustInput.safeParse({ setOnHand: 12, reason: 'Stock count' }).success).toBe(true);
    expect(inventoryAdjustInput.safeParse({ reason: 'No change given' }).success).toBe(false);
    expect(inventoryAdjustInput.safeParse({ delta: 1, setOnHand: 1, reason: 'Both given' }).success).toBe(false);
    expect(inventoryAdjustInput.safeParse({ delta: 0, reason: 'Zero change' }).success).toBe(false);
    expect(inventoryAdjustInput.safeParse({ delta: 3, reason: 'ab' }).success).toBe(false);
  });
  it('a return needs items and a reason; a complaint cannot be resolved without a resolution', () => {
    const item = { orderItemId: '3f0c9b52-5a52-4a5e-9a53-0a2f5d0a5d11', quantity: 1 };
    expect(returnInput.safeParse({ reasonCode: 'damaged', items: [item] }).success).toBe(true);
    expect(returnInput.safeParse({ reasonCode: 'damaged', items: [] }).success).toBe(false);
    expect(returnInput.safeParse({ reasonCode: 'because', items: [item] }).success).toBe(false);
    expect(complaintPatch.safeParse({ status: 'resolved' }).success).toBe(false);
    expect(complaintPatch.safeParse({ status: 'resolved', resolution: 'Replacement sent' }).success).toBe(true);
    expect(complaintPatch.safeParse({ status: 'investigating' }).success).toBe(true);
  });
});
