import { assumptionsInput, evidenceInput, importQuotesRequest, productInput, productPatch, quoteInput, supplierInput, supplierPatch, CalcInputError } from '@nexa/shared';
import { z } from 'zod';
import { wsOf, type RouteContext } from '../app.js';
import { HttpError } from '../errors.js';
import {
  addEvidence, addQuote, computeEconomics, createProduct, createSupplier, getProductDetail, importQuotesCsv,
  listProducts, listSuppliers, setProductArchived, setSupplierArchived, snapshotScore, updateProduct, updateSupplier,
} from '../services/products.js';

const idParam = z.object({ id: z.string().uuid() });
const economicsQuery = z.object({ quoteId: z.string().uuid().optional() }).catchall(z.coerce.number());
const compareQuery = z.object({ ids: z.string().min(1) });
const listQuery = z.object({ archived: z.enum(['active', 'archived', 'all']).default('active') });

function parseEconomicsQuery(q: unknown) {
  const { quoteId, ...rest } = economicsQuery.parse(q);
  return { quoteId, assumptions: assumptionsInput.parse(rest) };
}

function wrapCalc<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((e) => {
    if (e instanceof CalcInputError) throw new HttpError(422, e.message, 'calc_input');
    throw e;
  });
}

export function registerProductRoutes({ app, deps: { db }, requireWorkspace }: RouteContext): void {
  const read = { preHandler: requireWorkspace('read') };
  const write = { preHandler: requireWorkspace('write') };
  const base = '/api/w/:workspaceId';

  app.get(`${base}/suppliers`, read, async (req) => ({ suppliers: await listSuppliers(db, wsOf(req).id, listQuery.parse(req.query).archived) }));
  app.post(`${base}/suppliers`, write, async (req, reply) => {
    const { id, actor } = wsOf(req);
    return reply.status(201).send(await createSupplier(db, id, supplierInput.parse(req.body), actor));
  });

  app.get(`${base}/products`, read, async (req) => ({ products: await listProducts(db, wsOf(req).id, listQuery.parse(req.query).archived) }));
  app.post(`${base}/products`, write, async (req, reply) => {
    const { id, actor } = wsOf(req);
    return reply.status(201).send(await createProduct(db, id, productInput.parse(req.body), actor));
  });

  // Registered before /products/:id so "compare" is not parsed as an id.
  app.get(`${base}/products/compare`, read, async (req) => {
    const { id: ws } = wsOf(req);
    const { ids } = compareQuery.parse(req.query);
    const list = z.array(z.string().uuid()).min(2).max(5).parse(ids.split(','));
    const assumptions = assumptionsInput.parse({});
    const items = await wrapCalc(() => Promise.all(list.map((pid) => computeEconomics(db, ws, pid, assumptions))));
    return { assumptions, items };
  });

  app.get(`${base}/products/:id`, read, async (req) => {
    const { id } = idParam.parse(req.params);
    return getProductDetail(db, wsOf(req).id, id);
  });

  app.post(`${base}/products/:id/quotes`, write, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send({ id: await addQuote(db, ws, id, quoteInput.parse(req.body), actor) });
  });

  app.post(`${base}/products/:id/evidence`, write, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send({ id: await addEvidence(db, ws, id, evidenceInput.parse(req.body), actor) });
  });

  app.patch(`${base}/products/:id`, write, async (req) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return updateProduct(db, ws, id, productPatch.parse(req.body), actor);
  });
  app.post(`${base}/products/:id/archive`, write, async (req) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return setProductArchived(db, ws, id, true, actor);
  });
  app.post(`${base}/products/:id/restore`, write, async (req) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return setProductArchived(db, ws, id, false, actor);
  });

  app.patch(`${base}/suppliers/:id`, write, async (req) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return updateSupplier(db, ws, id, supplierPatch.parse(req.body), actor);
  });
  app.post(`${base}/suppliers/:id/archive`, write, async (req) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return setSupplierArchived(db, ws, id, true, actor);
  });
  app.post(`${base}/suppliers/:id/restore`, write, async (req) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return setSupplierArchived(db, ws, id, false, actor);
  });

  /** CSV body is sent as JSON { csv, dryRun }. Any invalid row returns 422 with every problem listed by CSV row number; nothing is written. */
  app.post(`${base}/quotes/import`, { ...write, bodyLimit: 1_300_000 }, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    const body = importQuotesRequest.parse(req.body);
    const result = await importQuotesCsv(db, ws, body.csv, body.dryRun, actor);
    return reply.status(result.errors.length > 0 ? 422 : 200).send(result);
  });

  /** Read-only what-if calculation. Assumptions come from the query string and are echoed back. */
  app.get(`${base}/products/:id/economics`, read, async (req) => {
    const { id } = idParam.parse(req.params);
    const { quoteId, assumptions } = parseEconomicsQuery(req.query);
    return wrapCalc(() => computeEconomics(db, wsOf(req).id, id, assumptions, quoteId));
  });

  /** Stores a score snapshot using the supplied (or default) assumptions. */
  app.post(`${base}/products/:id/score`, write, async (req) => {
    const { id } = idParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    return wrapCalc(() => snapshotScore(db, ws, id, assumptionsInput.parse(req.body ?? {}), actor));
  });
}
