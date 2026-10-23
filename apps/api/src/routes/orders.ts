import {
  approveReturnInput, completeReturnInput, complaintInput, complaintNoteInput, complaintPatch, exceptionInput, inventoryAdjustInput, orderInput, orderPatch,
  paymentStatusInput, rejectReturnInput, reorderLevelInput, resolveExceptionInput, returnInput, simulateShipmentInput, transitionInput,
  COMPLAINT_STATUSES, EMIRATES, ORDER_STATUSES, PAYMENT_STATUSES, RETURN_STATUSES,
} from '@nexa/shared';
import { z } from 'zod';
import { wsOf, type RouteContext } from '../app.js';
import { OPS_REQUIRED_CREDENTIALS } from '../adapters/opsProviders.js';
import { addComplaintNote, createComplaint, getComplaint, listComplaints, updateComplaint } from '../services/complaints.js';
import { adjustInventory, listInventory, listMovements, setReorderLevel } from '../services/inventory.js';
import { latestSummaries, operationsSummary, THRESHOLDS } from '../services/operations.js';
import {
  createOrder, customerView, fulfilmentQueue, getOrderDetail, importStoreOrders, integrationMode, listOrders, recordException, resolveException, setPaymentStatus,
  simulateShipmentEvent, transitionOrder, updateOrder,
} from '../services/orders.js';
import { approveReturn, assignReturn, completeReturn, getReturn, listReturns, processRefund, rejectReturn, requestReturn, withdrawReturn } from '../services/returns.js';

const idParam = z.object({ id: z.string().uuid() });
const orderQuery = z.object({
  status: z.enum(ORDER_STATUSES).optional(), paymentStatus: z.enum(PAYMENT_STATUSES).optional(), emirate: z.enum(EMIRATES).optional(),
  q: z.string().trim().max(100).optional(), from: z.string().date().optional(), to: z.string().date().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
});
const inventoryQuery = z.object({ q: z.string().trim().max(100).optional(), lowOnly: z.enum(['true', 'false']).default('false'), includeArchived: z.enum(['true', 'false']).default('false') });
const returnQuery = z.object({ status: z.enum(RETURN_STATUSES).optional(), open: z.enum(['true', 'false']).default('false') });
const complaintQuery = z.object({ status: z.enum(COMPLAINT_STATUSES).optional(), open: z.enum(['true', 'false']).default('false'), assignedTo: z.string().uuid().optional(), orderId: z.string().uuid().optional() });
const assignBody = z.object({ userId: z.string().uuid().nullable() });
const idemHeader = z.string().min(8).max(100);

export function registerOrderRoutes({ app, deps, requireWorkspace }: RouteContext): void {
  const { db } = deps;
  const o = { db, providers: deps.ops };
  const read = { preHandler: requireWorkspace('read') };
  // 'write' (operator+) is the minimum. Refunds, approvals and closing complaints are refused again inside the service for
  // anyone below admin, and the refusal is written to the audit trail.
  const write = { preHandler: requireWorkspace('write') };
  const base = '/api/w/:workspaceId';

  // ---- operations overview
  app.get(`${base}/operations/summary`, read, async (req) => operationsSummary(db, wsOf(req).id));
  app.get(`${base}/operations/daily-summaries`, read, async (req) => ({ summaries: await latestSummaries(db, wsOf(req).id) }));
  app.get(`${base}/operations/providers`, read, async (req) => {
    const ws = wsOf(req).id;
    const required = deps.ops.required();
    const modes = { shipping: await integrationMode(db, ws, 'shipping'), payment: await integrationMode(db, ws, 'payment'), store: await integrationMode(db, ws, 'store') };
    const kinds = [['shipping', 'carrier'], ['payment', 'payment'], ['store', 'store']] as const;
    return {
      thresholds: THRESHOLDS,
      providers: kinds.map(([provider, kind]) => ({
        provider, mode: modes[provider], demoMode: modes[provider] !== 'live',
        adapter: (kind === 'carrier' ? deps.ops.carrier(modes[provider]) : kind === 'payment' ? deps.ops.payment(modes[provider]) : deps.ops.store(modes[provider])).name,
        missingCredentials: required[kind].missing, required: OPS_REQUIRED_CREDENTIALS[kind].map(({ env, what }) => ({ env, what })), liveEnabledInThisBuild: false,
      })),
      notice: 'Shipping, payments and the store are in DEMO MODE. Shipments, refunds and imported orders are simulated; nothing real is booked, charged or read.',
    };
  });

  // ---- orders
  app.get(`${base}/orders`, read, async (req) => listOrders(db, wsOf(req).id, orderQuery.parse(req.query)));
  app.post(`${base}/orders`, write, async (req, reply) => {
    const { id, actor } = wsOf(req);
    const idem = idemHeader.safeParse(req.headers['idempotency-key']);
    const out = await createOrder(db, id, orderInput.parse(req.body), actor, { idempotencyKey: idem.success ? idem.data : undefined });
    return reply.status(out.reused ? 200 : 201).send(out);
  });
  app.post(`${base}/orders/import-demo`, write, async (req) => { const { id, actor } = wsOf(req); return importStoreOrders(o, id, actor); });
  app.get(`${base}/orders/:id`, read, async (req) => getOrderDetail(db, wsOf(req).id, idParam.parse(req.params).id));
  app.patch(`${base}/orders/:id`, write, async (req) => { const { id: ws, actor } = wsOf(req); return updateOrder(db, ws, idParam.parse(req.params).id, orderPatch.parse(req.body), actor); });
  app.get(`${base}/orders/:id/customer-view`, read, async (req) => customerView(db, wsOf(req).id, idParam.parse(req.params).id));
  app.post(`${base}/orders/:id/transition`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    const b = transitionInput.parse(req.body);
    return transitionOrder(o, ws, idParam.parse(req.params).id, b.to, b.reason, actor);
  });
  app.post(`${base}/orders/:id/payment`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    const b = paymentStatusInput.parse(req.body);
    return setPaymentStatus(db, ws, idParam.parse(req.params).id, b.status, b.note, actor);
  });

  // ---- shipments (per order)
  app.post(`${base}/orders/:id/shipment/simulate`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return simulateShipmentEvent(o, ws, idParam.parse(req.params).id, simulateShipmentInput.parse(req.body).event, actor);
  });
  app.post(`${base}/orders/:id/shipment/exception`, write, async (req) => { const { id: ws, actor } = wsOf(req); return recordException(db, ws, idParam.parse(req.params).id, exceptionInput.parse(req.body), actor); });
  app.post(`${base}/orders/:id/shipment/exception/resolve`, write, async (req) => { const { id: ws, actor } = wsOf(req); return resolveException(db, ws, idParam.parse(req.params).id, resolveExceptionInput.parse(req.body), actor); });
  app.get(`${base}/fulfilment`, read, async (req) => fulfilmentQueue(db, wsOf(req).id));

  // ---- inventory
  app.get(`${base}/inventory`, read, async (req) => {
    const q = inventoryQuery.parse(req.query);
    return { items: await listInventory(db, wsOf(req).id, { q: q.q, lowOnly: q.lowOnly === 'true', includeArchived: q.includeArchived === 'true' }) };
  });
  app.post(`${base}/inventory/:id/adjust`, write, async (req) => { const { id: ws, actor } = wsOf(req); return adjustInventory(db, ws, idParam.parse(req.params).id, inventoryAdjustInput.parse(req.body), actor); });
  app.patch(`${base}/inventory/:id/reorder-level`, write, async (req) => { const { id: ws, actor } = wsOf(req); return setReorderLevel(db, ws, idParam.parse(req.params).id, reorderLevelInput.parse(req.body).reorderLevel, actor); });
  app.get(`${base}/inventory/:id/movements`, read, async (req) => ({ movements: await listMovements(db, wsOf(req).id, idParam.parse(req.params).id) }));

  // ---- returns and refunds
  app.get(`${base}/returns`, read, async (req) => {
    const q = returnQuery.parse(req.query);
    return { returns: await listReturns(db, wsOf(req).id, { status: q.status, open: q.open === 'true' }) };
  });
  app.get(`${base}/returns/:id`, read, async (req) => getReturn(db, wsOf(req).id, idParam.parse(req.params).id));
  app.post(`${base}/orders/:id/returns`, write, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send(await requestReturn(db, ws, idParam.parse(req.params).id, returnInput.parse(req.body), actor));
  });
  app.post(`${base}/returns/:id/approve`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return approveReturn(db, ws, idParam.parse(req.params).id, approveReturnInput.parse(req.body ?? {}), role, actor); });
  app.post(`${base}/returns/:id/reject`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return rejectReturn(db, ws, idParam.parse(req.params).id, rejectReturnInput.parse(req.body).note, role, actor); });
  app.post(`${base}/returns/:id/withdraw`, write, async (req) => { const { id: ws, actor } = wsOf(req); return withdrawReturn(db, ws, idParam.parse(req.params).id, actor); });
  app.post(`${base}/returns/:id/refund`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return processRefund(o, ws, idParam.parse(req.params).id, role, actor); });
  app.post(`${base}/returns/:id/complete`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return completeReturn(db, ws, idParam.parse(req.params).id, completeReturnInput.parse(req.body ?? {}).note, role, actor); });
  app.patch(`${base}/returns/:id/assign`, write, async (req) => { const { id: ws, actor } = wsOf(req); return assignReturn(db, ws, idParam.parse(req.params).id, assignBody.parse(req.body).userId, actor); });

  // ---- complaints
  app.get(`${base}/complaints`, read, async (req) => {
    const q = complaintQuery.parse(req.query);
    return { complaints: await listComplaints(db, wsOf(req).id, { status: q.status, open: q.open === 'true', assignedTo: q.assignedTo, orderId: q.orderId }) };
  });
  app.post(`${base}/complaints`, write, async (req, reply) => { const { id: ws, actor } = wsOf(req); return reply.status(201).send(await createComplaint(db, ws, complaintInput.parse(req.body), actor)); });
  app.get(`${base}/complaints/:id`, read, async (req) => getComplaint(db, wsOf(req).id, idParam.parse(req.params).id));
  app.patch(`${base}/complaints/:id`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return updateComplaint(db, ws, idParam.parse(req.params).id, complaintPatch.parse(req.body), role, actor); });
  app.post(`${base}/complaints/:id/notes`, write, async (req) => { const { id: ws, actor } = wsOf(req); return addComplaintNote(db, ws, idParam.parse(req.params).id, complaintNoteInput.parse(req.body).note, actor); });

  // People who can be assigned to returns and complaints.
  app.get(`${base}/operations/members`, read, async (req) => {
    const { rows } = await db.query(`SELECT u.id, u.display_name, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND u.is_active ORDER BY u.display_name`, [wsOf(req).id]);
    return { members: rows.map((r) => ({ id: r.id as string, name: r.display_name as string, role: r.role as string })) };
  });
}
