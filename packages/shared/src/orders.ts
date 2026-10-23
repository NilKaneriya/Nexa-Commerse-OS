import { z } from 'zod';
import { ContactError, normalizePhone } from './contact.js';

// ---- statuses and transitions ------------------------------------------------------------------

export const ORDER_STATUSES = ['draft', 'confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered', 'cancelled', 'return_requested', 'returned'] as const;
export const orderStatus = z.enum(ORDER_STATUSES);
export type OrderStatus = z.infer<typeof orderStatus>;
export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  draft: 'Draft', confirmed: 'Confirmed', processing: 'Processing', ready_to_ship: 'Ready to ship', shipped: 'Shipped', delivered: 'Delivered',
  cancelled: 'Cancelled', return_requested: 'Return/refund requested', returned: 'Returned',
};

/**
 * Explicit order lifecycle. return_requested and returned are only reachable through the returns workflow (which needs
 * authorisation), never through the plain transition endpoint.
 */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  draft: ['confirmed', 'cancelled'],
  confirmed: ['processing', 'cancelled'],
  processing: ['ready_to_ship', 'cancelled'],
  ready_to_ship: ['shipped', 'cancelled'],
  shipped: ['delivered', 'return_requested'],
  delivered: ['return_requested'],
  cancelled: [],
  return_requested: ['delivered', 'returned'],
  returned: [],
};

/** Statuses a person may move an order to through the plain transition endpoint. */
export const DIRECT_TRANSITION_TARGETS: OrderStatus[] = ['confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered', 'cancelled'];

/** Statuses in which stock is reserved for the order (confirmed up to, but not including, shipped). */
export const RESERVED_STATUSES: OrderStatus[] = ['confirmed', 'processing', 'ready_to_ship'];

export const PAYMENT_METHODS = ['cod', 'card', 'bank_transfer', 'unknown'] as const;
export const PAYMENT_STATUSES = ['unpaid', 'paid', 'partially_refunded', 'refunded'] as const;
export const EMIRATES = ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Ras Al Khaimah', 'Fujairah', 'Umm Al Quwain'] as const;

export const SHIPMENT_STATUSES = ['packed', 'in_transit', 'out_for_delivery', 'delivered', 'exception', 'cancelled'] as const;
export const SHIPMENT_STATUS_LABEL: Record<(typeof SHIPMENT_STATUSES)[number], string> = {
  packed: 'Packed', in_transit: 'In transit', out_for_delivery: 'Out for delivery', delivered: 'Delivered', exception: 'Delivery exception', cancelled: 'Cancelled',
};
export const EXCEPTION_KINDS = ['failed_attempt', 'customer_unavailable', 'address_issue', 'damaged', 'delayed', 'lost'] as const;
export const EXCEPTION_LABEL: Record<(typeof EXCEPTION_KINDS)[number], string> = {
  failed_attempt: 'Delivery attempt failed', customer_unavailable: 'Customer unavailable', address_issue: 'Address problem', damaged: 'Parcel damaged', delayed: 'Delayed', lost: 'Parcel lost',
};

// ---- money -------------------------------------------------------------------------------------------------

const toFils = (aed: number): number => Math.round(aed * 100);
const fromFils = (fils: number): number => fils / 100;

export interface OrderTotals { subtotalAed: number; discountAed: number; deliveryChargeAed: number; totalAed: number; vatIncludedAed: number; lines: { lineTotalAed: number }[] }

export class OrderCalcError extends Error {}

/**
 * Exact order maths in fils (integers), so totals never drift. Prices are VAT-inclusive, as in the catalogue.
 *   subtotal = sum(unit price x quantity)      total = subtotal - discount + delivery charge
 * The server always recomputes this; a total sent by a client is never trusted.
 */
export function computeOrderTotals(items: { unitPriceAed: number; quantity: number }[], discountAed = 0, deliveryChargeAed = 0, vatRate = 0.05): OrderTotals {
  if (items.length === 0) throw new OrderCalcError('An order needs at least one item');
  let subtotal = 0;
  const lines = items.map((i) => {
    if (!Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 1000) throw new OrderCalcError('Quantity must be a whole number from 1 to 1000');
    if (!Number.isFinite(i.unitPriceAed) || i.unitPriceAed <= 0) throw new OrderCalcError('Unit price must be positive');
    const line = toFils(i.unitPriceAed) * i.quantity;
    subtotal += line;
    return { lineTotalAed: fromFils(line) };
  });
  const discount = toFils(discountAed);
  const delivery = toFils(deliveryChargeAed);
  if (discount < 0 || delivery < 0) throw new OrderCalcError('Discount and delivery charge cannot be negative');
  if (discount > subtotal) throw new OrderCalcError('The discount cannot be larger than the subtotal');
  const total = subtotal - discount + delivery;
  return {
    subtotalAed: fromFils(subtotal), discountAed: fromFils(discount), deliveryChargeAed: fromFils(delivery), totalAed: fromFils(total),
    vatIncludedAed: fromFils(Math.round(total - total / (1 + vatRate))), lines,
  };
}

// ---- inputs ------------------------------------------------------------------------------------------------------

const phoneField = z.string().trim().min(1).max(40).superRefine((v, ctx) => {
  try { normalizePhone(v); } catch (e) { if (e instanceof ContactError) ctx.addIssue({ code: 'custom', message: e.message }); else throw e; }
});

export const orderItemInput = z.object({ productId: z.string().uuid(), quantity: z.number().int().min(1).max(1000) });
export type OrderItemInput = z.infer<typeof orderItemInput>;

export const orderInput = z.object({
  customerName: z.string().trim().min(1).max(200),
  customerPhone: phoneField,
  customerEmail: z.string().trim().email().max(254).nullable().optional(),
  deliveryAddress: z.string().trim().min(5).max(500),
  deliveryEmirate: z.enum(EMIRATES),
  items: z.array(orderItemInput).min(1).max(50),
  discountAed: z.number().min(0).max(1_000_000).default(0),
  deliveryChargeAed: z.number().min(0).max(5_000).default(0),
  paymentMethod: z.enum(PAYMENT_METHODS).default('cod'),
  leadId: z.string().uuid().nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
}).superRefine((v, ctx) => {
  const ids = v.items.map((i) => i.productId);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', path: ['items'], message: 'List each product once and set its quantity' });
});
export type OrderInput = z.infer<typeof orderInput>;

/** Edits are only allowed while the order is a draft. Items, when given, replace the whole list. */
export const orderPatch = z.object({
  customerName: z.string().trim().min(1).max(200).optional(),
  customerPhone: phoneField.optional(),
  customerEmail: z.string().trim().email().max(254).nullable().optional(),
  deliveryAddress: z.string().trim().min(5).max(500).optional(),
  deliveryEmirate: z.enum(EMIRATES).optional(),
  items: z.array(orderItemInput).min(1).max(50).optional(),
  discountAed: z.number().min(0).max(1_000_000).optional(),
  deliveryChargeAed: z.number().min(0).max(5_000).optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  leadId: z.string().uuid().nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

export const transitionInput = z.object({ to: orderStatus, reason: z.string().trim().min(3).max(300).optional() });
export const paymentStatusInput = z.object({ status: z.enum(['unpaid', 'paid']), note: z.string().trim().max(300).optional() });

export const exceptionInput = z.object({ kind: z.enum(EXCEPTION_KINDS), note: z.string().trim().min(3).max(500) });
export const resolveExceptionInput = z.object({ note: z.string().trim().min(3).max(500), expectedDeliveryDate: z.string().date().optional() });
export const simulateShipmentInput = z.object({ event: z.enum(['out_for_delivery', 'delivered']) });

// ---- inventory -----------------------------------------------------------------------------------------------------

export const inventoryAdjustInput = z.object({
  /** Change in units on hand: positive to receive stock, negative to remove it. */
  delta: z.number().int().min(-100_000).max(100_000).optional(),
  /** Or set the counted quantity directly (a stock count). */
  setOnHand: z.number().int().min(0).max(1_000_000).optional(),
  reason: z.string().trim().min(3).max(300),
}).superRefine((v, ctx) => {
  if ((v.delta === undefined) === (v.setOnHand === undefined)) ctx.addIssue({ code: 'custom', path: ['delta'], message: 'Provide either delta or setOnHand' });
  if (v.delta === 0) ctx.addIssue({ code: 'custom', path: ['delta'], message: 'The change cannot be zero' });
});
export const reorderLevelInput = z.object({ reorderLevel: z.number().int().min(0).max(100_000) });

// ---- returns, refunds and complaints ----------------------------------------------------------------------------------

export const RETURN_STATUSES = ['requested', 'approved', 'rejected', 'refund_simulated', 'completed', 'withdrawn'] as const;
export const RETURN_STATUS_LABEL: Record<(typeof RETURN_STATUSES)[number], string> = {
  requested: 'Requested', approved: 'Approved', rejected: 'Rejected', refund_simulated: 'Refund simulated', completed: 'Completed', withdrawn: 'Withdrawn',
};
export const RETURN_REASONS = ['damaged', 'wrong_item', 'not_as_described', 'changed_mind', 'late_delivery', 'other'] as const;
export const RETURN_REASON_LABEL: Record<(typeof RETURN_REASONS)[number], string> = {
  damaged: 'Damaged or faulty', wrong_item: 'Wrong item sent', not_as_described: 'Not as described', changed_mind: 'Changed their mind', late_delivery: 'Arrived too late', other: 'Other',
};

export const returnInput = z.object({
  kind: z.enum(['return', 'refund']).default('return'),
  reasonCode: z.enum(RETURN_REASONS),
  reasonText: z.string().trim().max(1000).nullable().optional(),
  items: z.array(z.object({ orderItemId: z.string().uuid(), quantity: z.number().int().min(1).max(1000) })).min(1).max(50),
  /** Optional. Defaults to the value of the returned items. Never above the unrefunded part of the order. */
  refundAmountAed: z.number().positive().max(1_000_000).optional(),
});
export const approveReturnInput = z.object({ note: z.string().trim().max(500).optional(), restock: z.boolean().default(false) });
export const rejectReturnInput = z.object({ note: z.string().trim().min(3).max(500) });
export const completeReturnInput = z.object({ note: z.string().trim().max(500).optional() });

export const COMPLAINT_STATUSES = ['open', 'investigating', 'resolved', 'closed'] as const;
export const COMPLAINT_CATEGORIES = ['delivery', 'product', 'service', 'billing', 'other'] as const;
export const complaintInput = z.object({
  subject: z.string().trim().min(3).max(200),
  description: z.string().trim().min(3).max(2000),
  category: z.enum(COMPLAINT_CATEGORIES).default('other'),
  severity: z.enum(['low', 'medium', 'high']).default('medium'),
  orderId: z.string().uuid().nullable().optional(),
  leadId: z.string().uuid().nullable().optional(),
  assignedTo: z.string().uuid().nullable().optional(),
});
export const complaintPatch = z.object({
  status: z.enum(COMPLAINT_STATUSES).optional(),
  assignedTo: z.string().uuid().nullable().optional(),
  severity: z.enum(['low', 'medium', 'high']).optional(),
  resolution: z.string().trim().min(3).max(2000).optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' })
  .superRefine((v, ctx) => {
    if ((v.status === 'resolved' || v.status === 'closed') && !v.resolution) ctx.addIssue({ code: 'custom', path: ['resolution'], message: 'Describe how it was resolved' });
  });
export const complaintNoteInput = z.object({ note: z.string().trim().min(1).max(1000) });
