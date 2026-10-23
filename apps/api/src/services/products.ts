import {
  QUOTE_CSV_COLUMNS,
  QUOTE_CSV_REQUIRED,
  assumptionsInput,
  computeCostBreakdown,
  parseCsv,
  scoreProduct,
  type AssumptionsInput,
  type CostBreakdown,
  type EvidenceInput,
  type ProductInput,
  type ProductPatch,
  type ProductScore,
  type QuoteInput,
  type SupplierInput,
  type SupplierPatch,
} from '@nexa/shared';
import { z } from 'zod';
import { withTx, type Db } from '../db/pool.js';
import { HttpError, conflict, notFound } from '../errors.js';
import { audit, type Actor } from './audit.js';

// ---- row mappers -----------------------------------------------------------

interface ProductRow {
  id: string; sku: string; name: string; category: string | null; description: string | null;
  selling_price_aed: number; status: string; competition_level: number | null; competition_quality: string;
  created_at: string; updated_at: string; archived_at: string | null;
}
const mapProduct = (r: ProductRow) => ({
  id: r.id, sku: r.sku, name: r.name, category: r.category, description: r.description,
  sellingPriceAed: r.selling_price_aed, status: r.status as ProductInput['status'],
  competitionLevel: r.competition_level, competitionQuality: r.competition_quality as ProductInput['competitionQuality'],
  createdAt: r.created_at, updatedAt: r.updated_at, archivedAt: r.archived_at,
});

export interface QuoteRow {
  id: string; product_id: string; supplier_id: string; supplier_name: string; unit_price: number; currency: string;
  fx_to_aed: number; moq: number; lead_time_days: number | null; intl_shipping_per_unit_aed: number;
  duty_rate: number; clearance_handling_per_unit_aed: number; quality: string; quoted_at: string; notes: string | null;
}
export const mapQuote = (r: QuoteRow) => ({
  id: r.id, productId: r.product_id, supplierId: r.supplier_id, supplierName: r.supplier_name,
  unitPrice: r.unit_price, currency: r.currency, fxToAed: r.fx_to_aed, moq: r.moq, leadTimeDays: r.lead_time_days,
  intlShippingPerUnitAed: r.intl_shipping_per_unit_aed, dutyRate: r.duty_rate,
  clearanceHandlingPerUnitAed: r.clearance_handling_per_unit_aed,
  quality: r.quality as QuoteInput['quality'], quotedAt: r.quoted_at, notes: r.notes,
});
export type QuoteDto = ReturnType<typeof mapQuote>;

export const QUOTE_SELECT = `SELECT q.*, s.name AS supplier_name FROM supplier_quotes q
  JOIN suppliers s ON s.workspace_id = q.workspace_id AND s.id = q.supplier_id`;

// ---- suppliers -------------------------------------------------------------

export type ArchiveFilter = 'active' | 'archived' | 'all';
const archivedClause = (alias: string, f: ArchiveFilter) =>
  f === 'active' ? `AND ${alias}.archived_at IS NULL` : f === 'archived' ? `AND ${alias}.archived_at IS NOT NULL` : '';

export async function listSuppliers(db: Db, ws: string, filter: ArchiveFilter = 'active') {
  const { rows } = await db.query(
    `SELECT s.*, (SELECT count(*) FROM supplier_quotes q WHERE q.workspace_id = s.workspace_id AND q.supplier_id = s.id) AS quote_count
     FROM suppliers s WHERE s.workspace_id = $1 ${archivedClause('s', filter)} ORDER BY s.name`, [ws]);
  return rows.map((r) => ({
    id: r.id as string, name: r.name as string, country: r.country as string, contact: r.contact as string | null,
    notes: r.notes as string | null, reliabilityNote: r.reliability_note as string | null, quoteCount: r.quote_count as number,
    archivedAt: r.archived_at as string | null,
  }));
}

async function loadSupplierRow(db: Db, ws: string, id: string) {
  const { rows } = await db.query('SELECT * FROM suppliers WHERE workspace_id = $1 AND id = $2', [ws, id]);
  if (!rows[0]) throw notFound('Supplier');
  return rows[0] as { id: string; name: string; archived_at: string | null };
}

const archivedError = (what: string) => new HttpError(409, `${what} is archived. Restore it first.`, 'archived');

/** Builds "col = $n" pairs for only the fields the caller supplied. */
function buildUpdate(map: Record<string, unknown>, columns: Record<string, string>, startAt: number) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, col] of Object.entries(columns)) {
    if (map[key] !== undefined) { values.push(map[key]); sets.push(`${col} = $${startAt + values.length - 1}`); }
  }
  return { sets, values };
}

export async function updateSupplier(db: Db, ws: string, id: string, patch: SupplierPatch, actor: Actor) {
  const current = await loadSupplierRow(db, ws, id);
  if (current.archived_at) throw archivedError('Supplier');
  const { sets, values } = buildUpdate(patch, { name: 'name', country: 'country', contact: 'contact', notes: 'notes', reliabilityNote: 'reliability_note' }, 3);
  await db.query(`UPDATE suppliers SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2`, [ws, id, ...values]);
  await audit(db, { workspaceId: ws, actor, action: 'supplier.updated', entityType: 'supplier', entityId: id, metadata: { fields: Object.keys(patch) } });
  return (await listSuppliers(db, ws, 'all')).find((s) => s.id === id)!;
}

export async function setSupplierArchived(db: Db, ws: string, id: string, archived: boolean, actor: Actor) {
  await loadSupplierRow(db, ws, id);
  await db.query(`UPDATE suppliers SET archived_at = ${archived ? 'COALESCE(archived_at, now())' : 'NULL'} WHERE workspace_id = $1 AND id = $2`, [ws, id]);
  await audit(db, { workspaceId: ws, actor, action: archived ? 'supplier.archived' : 'supplier.restored', entityType: 'supplier', entityId: id });
  return (await listSuppliers(db, ws, 'all')).find((s) => s.id === id)!;
}

export async function createSupplier(db: Db, ws: string, input: SupplierInput, actor: Actor) {
  const { rows } = await db.query(
    `INSERT INTO suppliers (workspace_id, name, country, contact, notes, reliability_note)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ws, input.name, input.country, input.contact ?? null, input.notes ?? null, input.reliabilityNote ?? null]);
  const id = rows[0].id as string;
  await audit(db, { workspaceId: ws, actor, action: 'supplier.created', entityType: 'supplier', entityId: id });
  return { id, ...input };
}

// ---- products --------------------------------------------------------------

export async function createProduct(db: Db, ws: string, input: ProductInput, actor: Actor) {
  try {
    const { rows } = await db.query<ProductRow>(
      `INSERT INTO products (workspace_id, sku, name, category, description, selling_price_aed, status, competition_level, competition_quality)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [ws, input.sku, input.name, input.category ?? null, input.description ?? null, input.sellingPriceAed,
       input.status, input.competitionLevel ?? null, input.competitionQuality]);
    const row = rows[0]!;
    await audit(db, { workspaceId: ws, actor, action: 'product.created', entityType: 'product', entityId: row.id, metadata: { sku: input.sku } });
    return mapProduct(row);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw conflict(`SKU "${input.sku}" already exists in this workspace`);
    throw e;
  }
}

async function loadProductRow(db: Db, ws: string, id: string): Promise<ProductRow> {
  const { rows } = await db.query<ProductRow>('SELECT * FROM products WHERE workspace_id = $1 AND id = $2', [ws, id]);
  if (!rows[0]) throw notFound('Product');
  return rows[0];
}

export interface ProductEconomicsSummary {
  landedCostAed: number; marginPct: number; breakEvenCpaAed: number;
  basis: 'verified' | 'estimate' | 'assumption'; shippingEntered: boolean;
}

/** The cheapest quote by landed cost, exactly as computeEconomics chooses it, summarised for list views. Null when nothing can be computed. */
export function summariseEconomics(sellingPriceAed: number, quotes: QuoteDto[], a: AssumptionsInput = assumptionsInput.parse({})): ProductEconomicsSummary | null {
  if (quotes.length === 0) return null;
  try {
    const costed = quotes.map((q) => ({ q, c: costsForQuote(sellingPriceAed, q, a) }));
    const best = costed.reduce((b, x) => (x.c.landedCostAed < b.c.landedCostAed ? x : b));
    return {
      landedCostAed: best.c.landedCostAed, marginPct: best.c.grossMarginPct, breakEvenCpaAed: best.c.breakEvenCpaAed,
      basis: best.q.quality, shippingEntered: best.q.intlShippingPerUnitAed > 0,
    };
  } catch {
    return null;
  }
}

export async function listProducts(db: Db, ws: string, filter: ArchiveFilter = 'active') {
  const [{ rows }, quoteRows] = await Promise.all([
    db.query(
      `SELECT p.*,
         (SELECT count(*) FROM supplier_quotes q WHERE q.workspace_id = p.workspace_id AND q.product_id = p.id) AS quote_count,
         (SELECT count(*) FROM product_evidence e WHERE e.workspace_id = p.workspace_id AND e.product_id = p.id) AS evidence_count,
         (SELECT max(e.created_at) FROM product_evidence e WHERE e.workspace_id = p.workspace_id AND e.product_id = p.id) AS latest_evidence_at,
         ls.total AS score_total, ls.band AS score_band, ls.confidence AS score_confidence, ls.computed_at AS scored_at
       FROM products p
       LEFT JOIN LATERAL (SELECT total, band, confidence, computed_at FROM product_scores s
          WHERE s.workspace_id = p.workspace_id AND s.product_id = p.id ORDER BY computed_at DESC LIMIT 1) ls ON true
       WHERE p.workspace_id = $1 ${archivedClause('p', filter)} ORDER BY p.created_at DESC`, [ws]),
    db.query<QuoteRow>(`${QUOTE_SELECT} WHERE q.workspace_id = $1`, [ws]),
  ]);
  const byProduct = new Map<string, QuoteDto[]>();
  for (const q of quoteRows.rows.map(mapQuote)) byProduct.set(q.productId, [...(byProduct.get(q.productId) ?? []), q]);
  return rows.map((r) => {
    const product = mapProduct(r as ProductRow);
    const quotes = byProduct.get(product.id) ?? [];
    const hasVerifiedQuote = quotes.some((q) => q.quality === 'verified');
    return {
      ...product,
      quoteCount: r.quote_count as number,
      evidenceCount: r.evidence_count as number,
      latestScore: r.score_total === null ? null : { total: r.score_total as number, band: r.score_band as string, confidence: r.score_confidence as number, computedAt: r.scored_at as string },
      economics: summariseEconomics(product.sellingPriceAed, quotes),
      latestEvidenceAt: r.latest_evidence_at ? new Date(r.latest_evidence_at as string).toISOString() : null,
      hasVerifiedQuote,
      supplierStatus: (quotes.length === 0 ? 'none' : hasVerifiedQuote ? 'verified' : 'unverified') as 'none' | 'unverified' | 'verified',
    };
  });
}

export async function listQuotes(db: Db, ws: string, productId: string) {
  const { rows } = await db.query<QuoteRow>(`${QUOTE_SELECT} WHERE q.workspace_id = $1 AND q.product_id = $2 ORDER BY q.created_at DESC`, [ws, productId]);
  return rows.map(mapQuote);
}

export async function listEvidence(db: Db, ws: string, productId: string) {
  const { rows } = await db.query(
    'SELECT * FROM product_evidence WHERE workspace_id = $1 AND product_id = $2 ORDER BY created_at DESC', [ws, productId]);
  return rows.map((r) => ({
    id: r.id as string, kind: r.kind as string, label: r.label as string, strength: r.strength as number,
    quality: r.quality as EvidenceInput['quality'], source: r.source as string | null,
  }));
}

export async function getProductDetail(db: Db, ws: string, id: string) {
  const product = mapProduct(await loadProductRow(db, ws, id));
  const [quotes, evidence, scores] = await Promise.all([
    listQuotes(db, ws, id),
    listEvidence(db, ws, id),
    db.query(`SELECT total, confidence, band, breakdown, computed_by, computed_at FROM product_scores
              WHERE workspace_id = $1 AND product_id = $2 ORDER BY computed_at DESC LIMIT 10`, [ws, id]),
  ]);
  return {
    product, quotes, evidence,
    scoreHistory: scores.rows.map((r) => ({
      total: r.total as number, confidence: r.confidence as number, band: r.band as string,
      breakdown: r.breakdown as ProductScore, computedBy: r.computed_by as string, computedAt: r.computed_at as string,
    })),
  };
}

const DUP_MESSAGE = 'This supplier already has a quote for this product with the same price, currency, MOQ and date';

export async function addQuote(db: Db, ws: string, productId: string, input: QuoteInput, actor: Actor) {
  const product = await loadProductRow(db, ws, productId);
  if (product.archived_at) throw archivedError('Product');
  const sup = await db.query<{ archived_at: string | null }>('SELECT archived_at FROM suppliers WHERE workspace_id = $1 AND id = $2', [ws, input.supplierId]);
  if (!sup.rows[0]) throw notFound('Supplier');
  if (sup.rows[0].archived_at) throw archivedError('Supplier');
  try {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO supplier_quotes (workspace_id, product_id, supplier_id, unit_price, currency, fx_to_aed, moq, lead_time_days,
         intl_shipping_per_unit_aed, duty_rate, clearance_handling_per_unit_aed, quality, quoted_at, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13::date, current_date),$14) RETURNING id`,
      [ws, productId, input.supplierId, input.unitPrice, input.currency, input.fxToAed, input.moq, input.leadTimeDays ?? null,
       input.intlShippingPerUnitAed, input.dutyRate, input.clearanceHandlingPerUnitAed, input.quality, input.quotedAt ?? null, input.notes ?? null]);
    const id = rows[0]!.id;
    await audit(db, { workspaceId: ws, actor, action: 'quote.created', entityType: 'supplier_quote', entityId: id, metadata: { productId } });
    return id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw conflict(DUP_MESSAGE);
    throw e;
  }
}

export async function addEvidence(db: Db, ws: string, productId: string, input: EvidenceInput, actor: Actor) {
  const product = await loadProductRow(db, ws, productId);
  if (product.archived_at) throw archivedError('Product');
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO product_evidence (workspace_id, product_id, kind, label, strength, quality, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ws, productId, input.kind, input.label, input.strength, input.quality, input.source ?? null]);
  const id = rows[0]!.id;
  await audit(db, { workspaceId: ws, actor, action: 'evidence.created', entityType: 'product_evidence', entityId: id, metadata: { productId } });
  return id;
}

// ---- economics and scoring -------------------------------------------------

export interface Economics {
  productId: string;
  sku: string;
  name: string;
  sellingPriceAed: number;
  quote: QuoteDto;
  costs: CostBreakdown;
  score: ProductScore;
  assumptions: AssumptionsInput;
}

export function costsForQuote(sellingPriceAed: number, q: QuoteDto, a: AssumptionsInput): CostBreakdown {
  return computeCostBreakdown({
    quoteUnitPrice: q.unitPrice, quoteCurrency: q.currency, fxToAed: q.fxToAed,
    intlShippingPerUnitAed: q.intlShippingPerUnitAed, dutyRate: q.dutyRate,
    clearanceHandlingPerUnitAed: q.clearanceHandlingPerUnitAed,
    packagingAed: a.packagingAed, lastMileDeliveryAed: a.lastMileDeliveryAed, returnShippingAed: a.returnShippingAed,
    sellingPriceInclVat: sellingPriceAed, vatRate: a.vatRate, paymentFeeRate: a.paymentFeeRate,
    paymentFeeFixedAed: a.paymentFeeFixedAed, returnRate: a.returnRate,
    adCostPerClickAed: a.adCostPerClickAed, conversionRate: a.conversionRate,
  });
}

/** Uses the requested quote, otherwise the quote with the lowest landed cost. */
export async function computeEconomics(db: Db, ws: string, productId: string, a: AssumptionsInput, quoteId?: string): Promise<Economics> {
  const product = await loadProductRow(db, ws, productId);
  const [quotes, evidence] = await Promise.all([listQuotes(db, ws, productId), listEvidence(db, ws, productId)]);
  if (quotes.length === 0) throw new HttpError(422, 'Add at least one supplier quote before calculating economics', 'no_quote');

  let chosen: QuoteDto | undefined;
  if (quoteId) {
    chosen = quotes.find((q) => q.id === quoteId);
    if (!chosen) throw notFound('Quote');
  } else {
    chosen = quotes.reduce((best, q) =>
      costsForQuote(product.selling_price_aed, q, a).landedCostAed < costsForQuote(product.selling_price_aed, best, a).landedCostAed ? q : best);
  }
  const costs = costsForQuote(product.selling_price_aed, chosen, a);
  const leadTimes = quotes.map((q) => q.leadTimeDays).filter((n): n is number => n !== null);
  const score = scoreProduct({
    costs, evidence,
    supplier: {
      quoteCount: quotes.length,
      leadTimeDays: leadTimes.length ? Math.min(...leadTimes) : null,
      hasVerifiedQuote: quotes.some((q) => q.quality === 'verified'),
    },
    competitionLevel: product.competition_level,
    competitionQuality: product.competition_quality as ProductInput['competitionQuality'],
  });
  return { productId, sku: product.sku, name: product.name, sellingPriceAed: product.selling_price_aed, quote: chosen, costs, score, assumptions: a };
}

export async function snapshotScore(db: Db, ws: string, productId: string, a: AssumptionsInput, actor: Actor) {
  const product = await loadProductRow(db, ws, productId);
  if (product.archived_at) throw archivedError('Product');
  const econ = await computeEconomics(db, ws, productId, a);
  await db.query(
    `INSERT INTO product_scores (workspace_id, product_id, total, confidence, band, breakdown, assumptions, computed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [ws, productId, econ.score.total, econ.score.confidence, econ.score.band, JSON.stringify(econ.score), JSON.stringify(a), actor.type]);
  await audit(db, { workspaceId: ws, actor, action: 'product.scored', entityType: 'product', entityId: productId, metadata: { total: econ.score.total } });
  return econ;
}

export interface RescoreResult {
  scored: { productId: string; total: number; band: string }[];
  /** Expected and harmless: the product has no quote yet. */
  skipped: { productId: string; reason: string }[];
  /** Unexpected failures. A non-empty list marks the whole run as failed so a human notices. */
  errors: { productId: string; reason: string }[];
}

/**
 * Re-scores every ACTIVE (non-archived) product. One product failing never stops the others;
 * failures are collected and reported rather than thrown.
 */
export async function rescoreAll(
  db: Db, ws: string, a: AssumptionsInput, actor: Actor, onError?: (productId: string, err: unknown) => void,
): Promise<RescoreResult> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM products WHERE workspace_id = $1 AND archived_at IS NULL ORDER BY created_at', [ws]);
  const out: RescoreResult = { scored: [], skipped: [], errors: [] };
  for (const { id } of rows) {
    try {
      const e = await snapshotScore(db, ws, id, a, actor);
      out.scored.push({ productId: id, total: e.score.total, band: e.score.band });
    } catch (err) {
      if (err instanceof HttpError && err.code === 'no_quote') {
        out.skipped.push({ productId: id, reason: err.message });
      } else {
        onError?.(id, err);
        out.errors.push({ productId: id, reason: err instanceof HttpError ? err.message : 'Unexpected error while scoring' });
      }
    }
  }
  return out;
}

// ---- product editing and archiving ----------------------------------------

export async function updateProduct(db: Db, ws: string, id: string, patch: ProductPatch, actor: Actor) {
  const current = await loadProductRow(db, ws, id);
  if (current.archived_at) throw archivedError('Product');
  const { sets, values } = buildUpdate(patch, {
    sku: 'sku', name: 'name', category: 'category', description: 'description', sellingPriceAed: 'selling_price_aed',
    status: 'status', competitionLevel: 'competition_level', competitionQuality: 'competition_quality',
  }, 3);
  try {
    const { rows } = await db.query<ProductRow>(
      `UPDATE products SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING *`, [ws, id, ...values]);
    await audit(db, { workspaceId: ws, actor, action: 'product.updated', entityType: 'product', entityId: id, metadata: { fields: Object.keys(patch) } });
    return mapProduct(rows[0]!);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw conflict(`SKU "${patch.sku}" already exists in this workspace`);
    throw e;
  }
}

/** Archiving hides a product from lists, scoring and new data entry. Nothing is deleted; restore brings it back. */
export async function setProductArchived(db: Db, ws: string, id: string, archived: boolean, actor: Actor) {
  await loadProductRow(db, ws, id);
  const { rows } = await db.query<ProductRow>(
    `UPDATE products SET archived_at = ${archived ? 'COALESCE(archived_at, now())' : 'NULL'}, updated_at = now()
     WHERE workspace_id = $1 AND id = $2 RETURNING *`, [ws, id]);
  await audit(db, { workspaceId: ws, actor, action: archived ? 'product.archived' : 'product.restored', entityType: 'product', entityId: id });
  return mapProduct(rows[0]!);
}

// ---- CSV import of supplier quotes ----------------------------------------

export const MAX_IMPORT_ROWS = 500;

export interface ImportRowError { row: number; field: string | null; message: string }
export interface ImportResult {
  dryRun: boolean;
  totalRows: number;
  validRows: number;
  imported: number;
  errors: ImportRowError[];
}

const quoteRowSchema = z.object({
  unitPrice: z.coerce.number().nonnegative().max(1_000_000),
  currency: z.string().trim().length(3, 'must be a 3-letter code such as USD').transform((v) => v.toUpperCase()),
  fxToAed: z.coerce.number().positive().max(10_000),
  moq: z.coerce.number().int().positive().max(1_000_000),
  leadTimeDays: z.coerce.number().int().min(0).max(365).nullable(),
  intlShippingPerUnitAed: z.coerce.number().nonnegative().max(1_000_000),
  dutyRatePercent: z.coerce.number().min(0).max(100),
  clearanceHandlingPerUnitAed: z.coerce.number().nonnegative().max(1_000_000),
  quality: z.enum(['verified', 'estimate', 'assumption']),
  quotedAt: z.string().date('must be a real date like 2026-10-31'),
  notes: z.string().max(1000).nullable(),
});

const CSV_TO_FIELD: Record<string, string> = {
  unit_price: 'unitPrice', currency: 'currency', fx_to_aed: 'fxToAed', moq: 'moq', lead_time_days: 'leadTimeDays',
  intl_shipping_per_unit_aed: 'intlShippingPerUnitAed', duty_rate_percent: 'dutyRatePercent',
  clearance_handling_per_unit_aed: 'clearanceHandlingPerUnitAed', quality: 'quality', quoted_at: 'quotedAt', notes: 'notes',
};
const FIELD_TO_CSV = Object.fromEntries(Object.entries(CSV_TO_FIELD).map(([k, v]) => [v, k]));

/**
 * All-or-nothing: if any row is invalid or duplicated, nothing is written and every problem is reported
 * with its CSV row number (row 1 is the header). dryRun validates without writing.
 */
export async function importQuotesCsv(db: Db, ws: string, csv: string, dryRun: boolean, actor: Actor): Promise<ImportResult> {
  const fail = (errors: ImportRowError[], total = 0): ImportResult => ({ dryRun, totalRows: total, validRows: 0, imported: 0, errors });

  let table: string[][];
  try { table = parseCsv(csv); } catch (e) { return fail([{ row: 1, field: null, message: (e as Error).message }]); }
  const header = (table.shift() ?? []).map((h) => h.trim().toLowerCase());
  const missing = QUOTE_CSV_REQUIRED.filter((c) => !header.includes(c));
  if (missing.length) return fail([{ row: 1, field: null, message: `Missing required column(s): ${missing.join(', ')}` }]);
  const unknown = header.filter((h) => !(QUOTE_CSV_COLUMNS as readonly string[]).includes(h));
  if (unknown.length) return fail([{ row: 1, field: null, message: `Unknown column(s): ${unknown.join(', ')}` }]);
  if (new Set(header).size !== header.length) return fail([{ row: 1, field: null, message: 'Duplicate column names in header' }]);
  const dataRows = table.filter((r) => r.some((c) => c.trim() !== ''));
  if (dataRows.length === 0) return fail([{ row: 1, field: null, message: 'The file has a header but no data rows' }]);
  if (dataRows.length > MAX_IMPORT_ROWS) {
    return fail([{ row: 1, field: null, message: `Too many rows (${dataRows.length}). Maximum is ${MAX_IMPORT_ROWS}` }], dataRows.length);
  }

  const [products, suppliers] = await Promise.all([
    db.query<{ id: string; sku: string; archived_at: string | null }>('SELECT id, sku, archived_at FROM products WHERE workspace_id = $1', [ws]),
    db.query<{ id: string; name: string; archived_at: string | null }>('SELECT id, name, archived_at FROM suppliers WHERE workspace_id = $1', [ws]),
  ]);
  const bySku = new Map(products.rows.map((p) => [p.sku.toLowerCase(), p]));
  const byName = new Map(suppliers.rows.map((s) => [s.name.toLowerCase(), s]));

  const errors: ImportRowError[] = [];
  type Parsed = z.infer<typeof quoteRowSchema>;
  const ready: { row: number; productId: string; supplierId: string; q: Parsed }[] = [];
  const seen = new Set<string>();
  const today = new Date().toISOString().slice(0, 10);

  dataRows.forEach((cells, idx) => {
    const row = idx + 2; // row 1 is the header
    if (cells.length > header.length) {
      errors.push({ row, field: null, message: `Too many values (${cells.length}, expected ${header.length})` });
      return;
    }
    const get = (col: string): string => (cells[header.indexOf(col)] ?? '').trim();
    const rowErrors: ImportRowError[] = [];

    const sku = get('sku');
    const product = bySku.get(sku.toLowerCase());
    if (!sku) rowErrors.push({ row, field: 'sku', message: 'is required' });
    else if (!product) rowErrors.push({ row, field: 'sku', message: `no product with SKU "${sku}" in this workspace` });
    else if (product.archived_at) rowErrors.push({ row, field: 'sku', message: `product "${sku}" is archived` });

    const supName = get('supplier_name');
    const supplier = byName.get(supName.toLowerCase());
    if (!supName) rowErrors.push({ row, field: 'supplier_name', message: 'is required' });
    else if (!supplier) rowErrors.push({ row, field: 'supplier_name', message: `no supplier named "${supName}" in this workspace` });
    else if (supplier.archived_at) rowErrors.push({ row, field: 'supplier_name', message: `supplier "${supName}" is archived` });

    const raw = {
      unitPrice: get('unit_price'),
      currency: get('currency') || 'AED',
      fxToAed: get('fx_to_aed') || '1',
      moq: get('moq') || '1',
      leadTimeDays: get('lead_time_days') === '' ? null : get('lead_time_days'),
      intlShippingPerUnitAed: get('intl_shipping_per_unit_aed') || '0',
      dutyRatePercent: get('duty_rate_percent') || '5',
      clearanceHandlingPerUnitAed: get('clearance_handling_per_unit_aed') || '0',
      quality: (get('quality') || 'estimate').toLowerCase(),
      quotedAt: get('quoted_at') || today,
      notes: get('notes') === '' ? null : get('notes'),
    };
    // Number('') is 0, so a blank unit price is rejected explicitly instead of silently becoming free.
    const priceBlank = get('unit_price') === '';
    if (priceBlank) rowErrors.push({ row, field: 'unit_price', message: 'is required' });
    const parsed = quoteRowSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '');
        if (key === 'unitPrice' && priceBlank) continue;
        rowErrors.push({ row, field: FIELD_TO_CSV[key] ?? key, message: issue.message });
      }
    }

    if (rowErrors.length === 0 && product && supplier && parsed.success) {
      const q = parsed.data;
      const sig = [product.id, supplier.id, q.currency, q.unitPrice, q.moq, q.quotedAt].join('|');
      if (seen.has(sig)) rowErrors.push({ row, field: null, message: 'duplicate of an earlier row in this file' });
      seen.add(sig);
      if (rowErrors.length === 0) ready.push({ row, productId: product.id, supplierId: supplier.id, q });
    }
    errors.push(...rowErrors);
  });

  // Duplicates against quotes that are already stored.
  if (ready.length) {
    const existing = await db.query<{ product_id: string; supplier_id: string; currency: string; unit_price: number; moq: number; quoted_at: string }>(
      'SELECT product_id, supplier_id, currency, unit_price, moq, quoted_at FROM supplier_quotes WHERE workspace_id = $1', [ws]);
    const stored = new Set(existing.rows.map((r) => [r.product_id, r.supplier_id, r.currency, r.unit_price, r.moq, r.quoted_at].join('|')));
    for (const r of ready) {
      if (stored.has([r.productId, r.supplierId, r.q.currency, r.q.unitPrice, r.q.moq, r.q.quotedAt].join('|'))) {
        errors.push({ row: r.row, field: null, message: 'duplicate of a quote that already exists (same supplier, product, price, currency, MOQ and date)' });
      }
    }
  }
  errors.sort((a, b) => a.row - b.row);
  const validRows = dataRows.length - new Set(errors.map((e) => e.row)).size;

  if (errors.length > 0 || dryRun) {
    return { dryRun, totalRows: dataRows.length, validRows, imported: 0, errors };
  }

  await withTx(db, async (client) => {
    for (const r of ready) {
      await client.query(
        `INSERT INTO supplier_quotes (workspace_id, product_id, supplier_id, unit_price, currency, fx_to_aed, moq, lead_time_days,
           intl_shipping_per_unit_aed, duty_rate, clearance_handling_per_unit_aed, quality, quoted_at, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [ws, r.productId, r.supplierId, r.q.unitPrice, r.q.currency, r.q.fxToAed, r.q.moq, r.q.leadTimeDays,
         r.q.intlShippingPerUnitAed, r.q.dutyRatePercent / 100, r.q.clearanceHandlingPerUnitAed, r.q.quality, r.q.quotedAt, r.q.notes]);
    }
    await audit(client, { workspaceId: ws, actor, action: 'quotes.imported', metadata: { count: ready.length } });
  });
  return { dryRun, totalRows: dataRows.length, validRows, imported: ready.length, errors: [] };
}
