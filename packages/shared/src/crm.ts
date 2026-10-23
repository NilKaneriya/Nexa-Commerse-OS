import { z } from 'zod';
import { ContactError, normalizeEmail, normalizePhone } from './contact.js';

export const LEAD_SOURCES = ['manual', 'website_form', 'whatsapp', 'instagram', 'meta_lead_ad', 'referral', 'event', 'import', 'other'] as const;
export const leadSource = z.enum(LEAD_SOURCES);
export type LeadSource = z.infer<typeof leadSource>;

/** unknown: never asked. requested: asked, no answer yet. granted: opted in. withdrawn: opted out, never message. */
export const CONSENT_STATUSES = ['unknown', 'requested', 'granted', 'withdrawn'] as const;
export const consentStatus = z.enum(CONSENT_STATUSES);
export type ConsentStatus = z.infer<typeof consentStatus>;

export const PIPELINE_STAGES = ['new', 'contacted', 'qualified', 'proposal', 'won', 'lost'] as const;
export const pipelineStage = z.enum(PIPELINE_STAGES);
export type PipelineStage = z.infer<typeof pipelineStage>;

const contactFields = (ctx: z.RefinementCtx, phone: string | null | undefined, email: string | null | undefined) => {
  for (const [field, fn, value] of [['phone', normalizePhone, phone], ['email', normalizeEmail, email]] as const) {
    try { fn(value); } catch (e) {
      if (e instanceof ContactError) ctx.addIssue({ code: 'custom', path: [field], message: e.message });
      else throw e;
    }
  }
};

export const leadInput = z.object({
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(40).nullable().optional(),
  email: z.string().trim().max(254).nullable().optional(),
  source: leadSource.default('manual'),
  sourceDetail: z.string().trim().max(200).nullable().optional(),
  consentStatus: consentStatus.default('unknown'),
  consentNote: z.string().trim().max(500).nullable().optional(),
  productInterestId: z.string().uuid().nullable().optional(),
  assignedTo: z.string().uuid().nullable().optional(),
}).superRefine((v, ctx) => {
  contactFields(ctx, v.phone, v.email);
  const hasPhone = (v.phone ?? '').trim() !== '';
  const hasEmail = (v.email ?? '').trim() !== '';
  if (!hasPhone && !hasEmail) ctx.addIssue({ code: 'custom', path: ['phone'], message: 'Provide a phone number or an email address' });
});
export type LeadInput = z.infer<typeof leadInput>;

// Explicit optionals (no defaults) so an edit can never overwrite stored values by accident.
export const leadPatch = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  email: z.string().trim().max(254).nullable().optional(),
  source: leadSource.optional(),
  sourceDetail: z.string().trim().max(200).nullable().optional(),
  consentStatus: consentStatus.optional(),
  consentNote: z.string().trim().max(500).nullable().optional(),
  productInterestId: z.string().uuid().nullable().optional(),
}).superRefine((v, ctx) => {
  if (Object.values(v).every((x) => x === undefined)) ctx.addIssue({ code: 'custom', message: 'Provide at least one field to update' });
  contactFields(ctx, v.phone, v.email);
});
export type LeadPatch = z.infer<typeof leadPatch>;

export const stageChange = z.object({
  stage: pipelineStage,
  lostReason: z.string().trim().min(3).max(300).optional(),
}).superRefine((v, ctx) => {
  if (v.stage === 'lost' && !v.lostReason) ctx.addIssue({ code: 'custom', path: ['lostReason'], message: 'Say why the lead was lost' });
});

export const assignInput = z.object({ userId: z.string().uuid().nullable() });
export const noteInput = z.object({ body: z.string().trim().min(1).max(4000) });

export const TASK_KINDS = ['task', 'follow_up'] as const;
export const taskInput = z.object({
  title: z.string().trim().min(1).max(300),
  kind: z.enum(TASK_KINDS).default('follow_up'),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
  assignedTo: z.string().uuid().nullable().optional(),
}).superRefine((v, ctx) => {
  if (v.kind === 'follow_up' && !v.dueAt) ctx.addIssue({ code: 'custom', path: ['dueAt'], message: 'A follow-up needs a due date and time' });
});
export type TaskInput = z.infer<typeof taskInput>;

export const taskPatch = z.object({
  status: z.enum(['open', 'done', 'cancelled']).optional(),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
  title: z.string().trim().min(1).max(300).optional(),
  assignedTo: z.string().uuid().nullable().optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

// ---- inbox ----------------------------------------------------------------

export const simulateInbound = z.object({
  text: z.string().trim().min(1).max(2000),
});
export const newDemoConversation = z.object({
  customerName: z.string().trim().min(1).max(200),
  phone: z.string().trim().min(1).max(40),
  text: z.string().trim().min(1).max(2000),
}).superRefine((v, ctx) => contactFields(ctx, v.phone, null));

export const sendMessageInput = z.object({
  text: z.string().trim().min(1).max(2000),
  /** Admin/owner only: send even though an AED amount is not a current catalogue price. Always audited. */
  overridePriceCheck: z.boolean().default(false),
});
export const approveDraftInput = z.object({
  /** Optional human edit of the draft before sending. */
  text: z.string().trim().min(1).max(2000).optional(),
  overridePriceCheck: z.boolean().default(false),
});
export const handoffInput = z.object({ reason: z.string().trim().min(3).max(300).default('Taken over by a team member') });
