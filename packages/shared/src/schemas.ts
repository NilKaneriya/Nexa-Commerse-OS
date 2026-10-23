import { z } from 'zod';

export const dataQuality = z.enum(['verified', 'estimate', 'assumption']);

export const roleSchema = z.enum(['owner', 'admin', 'operator', 'viewer']);
export type Role = z.infer<typeof roleSchema>;

export const loginRequest = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(200),
});
export type LoginRequest = z.infer<typeof loginRequest>;

export const supplierInput = z.object({
  name: z.string().trim().min(1).max(200),
  country: z.string().trim().min(2).max(80),
  contact: z.string().trim().max(300).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
  reliabilityNote: z.string().trim().max(500).optional().nullable(),
});
export type SupplierInput = z.infer<typeof supplierInput>;

export const productInput = z.object({
  sku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  category: z.string().trim().max(100).optional().nullable(),
  description: z.string().trim().max(4000).optional().nullable(),
  sellingPriceAed: z.number().positive().max(1_000_000),
  status: z.enum(['idea', 'researching', 'approved', 'rejected', 'active']).default('idea'),
  competitionLevel: z.number().min(0).max(1).nullable().optional(),
  competitionQuality: dataQuality.default('assumption'),
});
export type ProductInput = z.infer<typeof productInput>;

export const quoteInput = z.object({
  supplierId: z.string().uuid(),
  unitPrice: z.number().nonnegative().max(1_000_000),
  currency: z.string().length(3).toUpperCase().default('AED'),
  fxToAed: z.number().positive().max(10_000).default(1),
  moq: z.number().int().positive().max(1_000_000).default(1),
  leadTimeDays: z.number().int().min(0).max(365).nullable().optional(),
  intlShippingPerUnitAed: z.number().nonnegative().default(0),
  dutyRate: z.number().min(0).max(1).default(0.05),
  clearanceHandlingPerUnitAed: z.number().nonnegative().default(0),
  quality: dataQuality.default('estimate'),
  quotedAt: z.string().date().optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
});
export type QuoteInput = z.infer<typeof quoteInput>;

/** Partial updates: only the supplied fields change. At least one field is required. */
// Written out explicitly (not via .partial()) so schema defaults can never overwrite stored values.
export const productPatch = z.object({
  sku: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().max(100).nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  sellingPriceAed: z.number().positive().max(1_000_000).optional(),
  status: z.enum(['idea', 'researching', 'approved', 'rejected', 'active']).optional(),
  competitionLevel: z.number().min(0).max(1).nullable().optional(),
  competitionQuality: dataQuality.optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });
export type ProductPatch = z.infer<typeof productPatch>;

export const supplierPatch = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  country: z.string().trim().min(2).max(80).optional(),
  contact: z.string().trim().max(300).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  reliabilityNote: z.string().trim().max(500).nullable().optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });
export type SupplierPatch = z.infer<typeof supplierPatch>;

export const importQuotesRequest = z.object({
  csv: z.string().min(1).max(1_000_000),
  /** When true, validate and report but write nothing. */
  dryRun: z.boolean().default(false),
});

export const evidenceInput = z.object({
  kind: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(300),
  strength: z.number().min(0).max(1),
  quality: dataQuality,
  source: z.string().trim().max(500).optional().nullable(),
});
export type EvidenceInput = z.infer<typeof evidenceInput>;

/** Planning assumptions applied to a product's economics. All overridable per request. */
export const assumptionsInput = z.object({
  packagingAed: z.number().nonnegative().default(2),
  lastMileDeliveryAed: z.number().nonnegative().default(15),
  returnShippingAed: z.number().nonnegative().default(15),
  vatRate: z.number().min(0).max(1).default(0.05),
  paymentFeeRate: z.number().min(0).max(1).default(0.03),
  paymentFeeFixedAed: z.number().nonnegative().default(1),
  returnRate: z.number().min(0).max(1).default(0.1),
  adCostPerClickAed: z.number().nonnegative().default(1),
  conversionRate: z.number().min(0).max(1).default(0.03),
});
export type AssumptionsInput = z.infer<typeof assumptionsInput>;

export const economicsQuery = z.object({
  quoteId: z.string().uuid().optional(),
});
