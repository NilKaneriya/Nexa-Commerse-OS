import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCtx, type TestCtx } from './helpers.js';
import { setupOps, type OpsFixtures } from './opsFixtures.js';

let t: TestCtx;
let f: OpsFixtures;

beforeAll(async () => {
  t = await createTestCtx();
  f = await setupOps(t);
  await t.db.query(`UPDATE inventory_items SET on_hand = 1000 WHERE workspace_id = $1`, [f.ws]);
});
afterAll(() => t.close());

const post = (url: string, token: string, payload?: unknown) => f.call('POST', f.api(url), token, payload);
const getOrder = async (id: string) => (await f.call('GET', f.api(`/orders/${id}`), f.owner)).json();
const auditCount = async (action: string, entityId?: string) =>
  (await t.db.query(`SELECT count(*)::int n FROM audit_events WHERE action = $1 AND ($2::text IS NULL OR entity_id = $2::text)`, [action, entityId ?? null])).rows[0].n as number;

/** A delivered, paid order: lamp x2 (AED 200) with a AED 20 discount and AED 15 delivery, total 195. */
async function deliveredOrder(over: Record<string, unknown> = {}, paid = true) {
  const id = await f.order([[f.p.lamp.id, 2]], { discountAed: 20, deliveryChargeAed: 15, ...over });
  await f.advance(id, 'confirmed', 'processing', 'ready_to_ship', 'shipped', 'delivered');
  if (paid) await post(`/orders/${id}/payment`, f.owner, { status: 'paid', note: 'cash' });
  const d = await getOrder(id);
  return { id, itemId: d.items[0].id as string };
}
const request = (orderId: string, itemId: string, over: Record<string, unknown> = {}, token = f.operator) =>
  post(`/orders/${orderId}/returns`, token, { reasonCode: 'damaged', items: [{ orderItemId: itemId, quantity: 1 }], ...over });

describe('requesting a return', () => {
  it('works only on a delivered order, moves it to Return requested, and values the goods net of the discount', async () => {
    const draft = await f.order([[f.p.mug.id, 1]]);
    const item = (await getOrder(draft)).items[0].id;
    const early = await request(draft, item);
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toBe('order_not_delivered');

    const { id, itemId } = await deliveredOrder();
    const res = await request(id, itemId, { reasonText: 'Cracked base' });
    expect(res.statusCode).toBe(201);
    const r = res.json().return;
    expect(r).toMatchObject({ status: 'requested', statusLabel: 'Requested', reasonCode: 'damaged', refundAmountAed: 90, restock: false });
    expect(r.stageNote).toMatch(/No refund has been made/);
    expect((await getOrder(id)).order.status).toBe('return_requested');
    expect(res.json().history[0].event).toBe('return.requested');
  });

  it('validates quantities, amounts and open cases', async () => {
    const { id, itemId } = await deliveredOrder();
    const bad = [
      { items: [{ orderItemId: itemId, quantity: 3 }] }, // more than bought
      { items: [{ orderItemId: '00000000-0000-4000-8000-000000000000', quantity: 1 }] }, // not on this order
      { refundAmountAed: 500 }, // above the order total
      { refundAmountAed: 0 }, { items: [] }, { reasonCode: 'because' },
    ];
    for (const b of bad) {
      const res = await request(id, itemId, b);
      expect([400, 409], JSON.stringify(b)).toContain(res.statusCode);
    }
    expect((await request(id, itemId)).statusCode).toBe(201);
    const second = await request(id, itemId);
    expect(second.statusCode).toBe(409); // the order is now Return requested, so a second case cannot be opened
  });

  it('a viewer cannot request; another workspace cannot see or request', async () => {
    const { id, itemId } = await deliveredOrder();
    expect((await request(id, itemId, {}, f.viewer)).statusCode).toBe(403);
    expect((await f.call('POST', `/api/w/${f.otherWs}/orders/${id}/returns`, f.other, { reasonCode: 'damaged', items: [{ orderItemId: itemId, quantity: 1 }] })).statusCode).toBe(404);
  });
});

describe('approval, refund and completion', () => {
  it('walks requested -> approved -> refund simulated -> completed, labelled honestly at each step, and returns the order', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    const paymentCalls = t.payment.calls.length;

    const approved = (await post(`/returns/${rid}/approve`, f.admin, { note: 'Photo received' })).json();
    expect(approved.return).toMatchObject({ status: 'approved', statusLabel: 'Approved', decisionNote: 'Photo received' });
    expect(approved.return.stageNote).toMatch(/No refund has been made yet/);
    expect(t.payment.calls.length).toBe(paymentCalls);

    const refunded = (await post(`/returns/${rid}/refund`, f.admin)).json();
    expect(refunded.return.status).toBe('refund_simulated');
    expect(refunded.return.stageNote).toMatch(/SIMULATED/);
    expect(refunded.return.refund).toMatchObject({ simulated: true });
    expect(refunded.return.refund.reference).toMatch(/^SIMULATED-REFUND-/);
    expect(refunded.paymentMode).toBe('demo');
    expect(t.payment.calls.length).toBe(paymentCalls + 1);
    expect(t.payment.calls.at(-1)!.amountAed).toBe(90);
    expect((await getOrder(id)).order.payment.status).toBe('partially_refunded');

    const done = (await post(`/returns/${rid}/complete`, f.admin, { note: 'Goods inspected' })).json();
    expect(done.return).toMatchObject({ status: 'completed', statusLabel: 'Completed' });
    expect(done.return.stageNote).toMatch(/SIMULATED/);
    expect((await getOrder(id)).order.status).toBe('returned');
    expect(done.history.map((h: { event: string }) => h.event).reverse()).toEqual(['return.requested', 'return.approved', 'return.refund_simulated', 'return.completed']);
  });

  it('a full-value refund marks the order refunded', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId, { items: [{ orderItemId: itemId, quantity: 2 }], refundAmountAed: 195 })).json().return.id;
    await post(`/returns/${rid}/approve`, f.owner, {});
    await post(`/returns/${rid}/refund`, f.owner);
    expect((await getOrder(id)).order.payment.status).toBe('refunded');
  });

  it('operators cannot approve, reject, refund or complete; each refused attempt is audited and changes nothing', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    for (const [path, body] of [['approve', {}], ['reject', { note: 'No reason' }], ['refund', undefined], ['complete', {}]] as const) {
      const res = await post(`/returns/${rid}/${path}`, f.operator, body);
      expect(res.statusCode, path).toBe(403);
    }
    expect(await auditCount('return.denied', rid)).toBe(4);
    const ret = (await f.call('GET', f.api(`/returns/${rid}`), f.owner)).json().return;
    expect(ret.status).toBe('requested');
    const denied = (await t.db.query(`SELECT metadata, actor_user_id FROM audit_events WHERE action = 'return.denied' AND entity_id = $1 ORDER BY id`, [rid])).rows;
    expect(denied.map((d) => d.metadata.attempted)).toEqual(['approve', 'reject', 'refund', 'complete']);
    expect(denied.every((d) => d.actor_user_id === f.operatorId)).toBe(true);
    expect((await post(`/returns/${rid}/approve`, f.viewer, {})).statusCode).toBe(403);
  });

  it('enforces the order of steps', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    expect((await post(`/returns/${rid}/refund`, f.admin)).json().error).toBe('invalid_return_state'); // not approved
    expect((await post(`/returns/${rid}/complete`, f.admin, {})).json().error).toBe('invalid_return_state'); // no refund yet
    await post(`/returns/${rid}/approve`, f.admin, {});
    expect((await post(`/returns/${rid}/complete`, f.admin, {})).statusCode).toBe(409);
    expect((await post(`/returns/${rid}/reject`, f.admin, { note: 'too late?' })).statusCode).toBe(200); // approved can still be rejected before any refund
    expect((await post(`/returns/${rid}/approve`, f.admin, {})).statusCode).toBe(409);
    expect((await post(`/returns/${rid}/refund`, f.admin)).statusCode).toBe(409);
  });

  it('refuses a refund on an order that is not recorded as paid', async () => {
    const { id, itemId } = await deliveredOrder({}, false);
    const rid = (await request(id, itemId)).json().return.id as string;
    await post(`/returns/${rid}/approve`, f.admin, {});
    const res = await post(`/returns/${rid}/refund`, f.admin);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('order_unpaid');
    expect(t.payment.calls.find((c) => c.key === `refund-${rid}`)).toBeUndefined();
  });

  it('the refund is processed exactly once, however many times or how concurrently it is asked', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    await post(`/returns/${rid}/approve`, f.admin, {});
    const before = t.payment.calls.length;
    const results = await Promise.all([1, 2, 3, 4].map(() => post(`/returns/${rid}/refund`, f.admin)));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(new Set(results.map((r) => r.json().return.refund.reference)).size).toBe(1);
    expect((await post(`/returns/${rid}/refund`, f.admin)).statusCode).toBe(200);
    expect(t.payment.calls.length).toBe(before + 1);
    expect(await auditCount('return.refund_processed', rid)).toBe(1);
  });

  it('cannot refund more than the order total: a tampered amount is blocked, audited and never sent to the provider', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    await post(`/returns/${rid}/approve`, f.admin, {});
    await t.db.query('UPDATE returns SET refund_amount_aed = 99999 WHERE id = $1', [rid]);
    const before = t.payment.calls.length;
    const res = await post(`/returns/${rid}/refund`, f.admin);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('refund_exceeds_order');
    expect(t.payment.calls.length).toBe(before);
    expect(await auditCount('return.refund_blocked', rid)).toBe(1);
    expect((await getOrder(id)).order.payment.status).toBe('paid');
  });

  it('a payment provider outage leaves the return approved and nothing recorded as refunded; a retry then works', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    await post(`/returns/${rid}/approve`, f.admin, {});
    t.payment.failNext = true;
    const res = await post(`/returns/${rid}/refund`, f.admin);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('provider_unavailable');
    const ret = (await f.call('GET', f.api(`/returns/${rid}`), f.owner)).json().return;
    expect(ret).toMatchObject({ status: 'approved', refund: null });
    expect((await getOrder(id)).order.payment.status).toBe('paid');
    expect((await post(`/returns/${rid}/refund`, f.admin)).json().return.status).toBe('refund_simulated');
  });

  it('with the payment integration set to live, refunds are refused, name the missing credentials and fall back to nothing', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    await post(`/returns/${rid}/approve`, f.admin, {});
    await t.db.query(`INSERT INTO integration_status (workspace_id, provider, mode, status) VALUES ($1,'payment','live','configured') ON CONFLICT (workspace_id, provider) DO UPDATE SET mode = 'live'`, [f.ws]);
    const before = t.payment.calls.length;
    const res = await post(`/returns/${rid}/refund`, f.admin);
    const detail = (await f.call('GET', f.api(`/returns/${rid}`), f.owner)).json();
    await t.db.query(`UPDATE integration_status SET mode = 'mock' WHERE workspace_id = $1 AND provider = 'payment'`, [f.ws]);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('provider_not_configured');
    expect(res.json().message).toContain('PAYMENT_SECRET_KEY');
    expect(t.payment.calls.length).toBe(before);
    expect(detail.return.status).toBe('approved');
    expect(detail.paymentMode).toBe('live');
  });
});

describe('rejection, withdrawal, restock and assignment', () => {
  it('rejecting needs a note, returns the order to delivered, and a new request can follow', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    expect((await post(`/returns/${rid}/reject`, f.admin, {})).statusCode).toBe(400);
    const res = await post(`/returns/${rid}/reject`, f.admin, { note: 'Outside the return window' });
    expect(res.json().return).toMatchObject({ status: 'rejected', decisionNote: 'Outside the return window' });
    expect(res.json().return.stageNote).toMatch(/No refund will be made/);
    expect((await getOrder(id)).order.status).toBe('delivered');
    expect((await post(`/returns/${rid}/reject`, f.admin, { note: 'again please' })).statusCode).toBe(200); // repeat is a no-op
    expect((await request(id, itemId)).statusCode).toBe(201);
  });

  it('the requester can withdraw before a decision is carried out, but not after a refund', async () => {
    const a = await deliveredOrder();
    const ra = (await request(a.id, a.itemId)).json().return.id as string;
    const w = await post(`/returns/${ra}/withdraw`, f.operator);
    expect(w.json().return.status).toBe('withdrawn');
    expect((await getOrder(a.id)).order.status).toBe('delivered');
    const b = await deliveredOrder();
    const rb = (await request(b.id, b.itemId)).json().return.id as string;
    await post(`/returns/${rb}/approve`, f.admin, {});
    await post(`/returns/${rb}/refund`, f.admin);
    expect((await post(`/returns/${rb}/withdraw`, f.operator)).statusCode).toBe(409);
  });

  it('restocks the goods on completion only when asked, and only once', async () => {
    const stockNow = async () => (await f.stock(f.p.lamp.id)).on_hand;
    const yes = await deliveredOrder();
    const ry = (await request(yes.id, yes.itemId)).json().return.id as string;
    await post(`/returns/${ry}/approve`, f.admin, { restock: true });
    await post(`/returns/${ry}/refund`, f.admin);
    const before = await stockNow();
    await post(`/returns/${ry}/complete`, f.admin, {});
    expect(await stockNow()).toBe(before + 1);
    await post(`/returns/${ry}/complete`, f.admin, {});
    expect(await stockNow()).toBe(before + 1);
    expect((await t.db.query(`SELECT count(*)::int n FROM inventory_movements WHERE order_id = $1 AND kind = 'return_restock'`, [yes.id])).rows[0].n).toBe(1);

    const no = await deliveredOrder();
    const rn = (await request(no.id, no.itemId)).json().return.id as string;
    await post(`/returns/${rn}/approve`, f.admin, { restock: false });
    await post(`/returns/${rn}/refund`, f.admin);
    const mid = await stockNow();
    await post(`/returns/${rn}/complete`, f.admin, {});
    expect(await stockNow()).toBe(mid);
  });

  it('approving and rejecting at the same moment: exactly one wins and the state is consistent', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    const [a, b] = await Promise.all([post(`/returns/${rid}/approve`, f.admin, {}), post(`/returns/${rid}/reject`, f.owner, { note: 'Rejecting at the same time' })]);
    // Either order is legal (an approved return may still be rejected before any refund), but the result must be coherent:
    // approve-then-reject ends rejected with both calls OK; reject-then-approve ends rejected and the approval is refused.
    expect(b.statusCode === 200 || a.statusCode === 200).toBe(true);
    expect([a.statusCode, b.statusCode].every((c) => c === 200 || c === 409)).toBe(true);
    const final = (await f.call('GET', f.api(`/returns/${rid}`), f.owner)).json().return.status;
    expect(['approved', 'rejected']).toContain(final);
    expect((await getOrder(id)).order.status).toBe(final === 'rejected' ? 'delivered' : 'return_requested');
  });

  it('assigns an owner who must be a member of this workspace', async () => {
    const { id, itemId } = await deliveredOrder();
    const rid = (await request(id, itemId)).json().return.id as string;
    const ok = await f.call('PATCH', f.api(`/returns/${rid}/assign`), f.operator, { userId: f.adminId });
    expect(ok.json().return.assigneeName).toBe('admin');
    const foreign = (await t.db.query(`SELECT id FROM users WHERE email = 'owner@other.demo'`)).rows[0].id;
    expect((await f.call('PATCH', f.api(`/returns/${rid}/assign`), f.operator, { userId: foreign })).statusCode).toBe(400);
    expect((await f.call('PATCH', f.api(`/returns/${rid}/assign`), f.viewer, { userId: f.adminId })).statusCode).toBe(403);
    expect((await f.call('PATCH', f.api(`/returns/${rid}/assign`), f.owner, { userId: null })).json().return.assignedTo).toBeNull();
  });

  it('lists and filters returns, and keeps them private to the workspace', async () => {
    const all = (await f.call('GET', f.api('/returns'), f.viewer)).json().returns;
    expect(all.length).toBeGreaterThan(3);
    const open = (await f.call('GET', f.api('/returns?open=true'), f.viewer)).json().returns;
    expect(open.every((r: { status: string }) => ['requested', 'approved', 'refund_simulated'].includes(r.status))).toBe(true);
    expect((await f.call('GET', f.api('/returns?status=completed'), f.viewer)).json().returns.every((r: { status: string }) => r.status === 'completed')).toBe(true);
    expect((await f.call('GET', `/api/w/${f.otherWs}/returns`, f.other)).json().returns).toEqual([]);
    expect((await f.call('GET', `/api/w/${f.otherWs}/returns/${all[0].id}`, f.other)).statusCode).toBe(404);
  });
});

describe('complaints', () => {
  const complaint = (over: Record<string, unknown> = {}, token = f.operator) => f.call('POST', f.api('/complaints'), token, { subject: 'Late delivery', description: 'It took a week.', category: 'delivery', severity: 'high', ...over });
  const patch = (id: string, payload: unknown, token = f.operator) => f.call('PATCH', f.api(`/complaints/${id}`), token, payload);

  it('records a complaint against an order with severity, category and history', async () => {
    const { id } = await deliveredOrder();
    const res = await complaint({ orderId: id });
    expect(res.statusCode).toBe(201);
    expect(res.json().complaint).toMatchObject({ status: 'open', severity: 'high', category: 'delivery', orderId: id, open: true });
    expect(res.json().complaint.orderNumber).toMatch(/^NX-/);
    expect((await getOrder(id)).complaints).toHaveLength(1);
    expect(res.json().history[0].event).toBe('complaint.created');
  });

  it('refuses an order or lead from another workspace, and a viewer', async () => {
    const { id } = await deliveredOrder();
    expect((await f.call('POST', `/api/w/${f.otherWs}/complaints`, f.other, { subject: 'Cross workspace', description: 'x y z', orderId: id })).statusCode).toBe(400);
    expect((await complaint({}, f.viewer)).statusCode).toBe(403);
    expect((await complaint({ orderId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(400);
  });

  it('follows open -> investigating -> resolved -> closed, with a resolution required and closing reserved for admins', async () => {
    const id = (await complaint()).json().complaint.id as string;
    expect((await patch(id, { status: 'resolved' })).statusCode).toBe(400);
    expect((await patch(id, { status: 'investigating' })).json().complaint.status).toBe('investigating');
    const resolved = await patch(id, { status: 'resolved', resolution: 'Courier apologised and refunded the delivery fee' });
    expect(resolved.json().complaint).toMatchObject({ status: 'resolved', open: false });
    expect(resolved.json().complaint.resolvedAt).toBeTruthy();
    const denied = await patch(id, { status: 'closed', resolution: 'Closed after follow-up' }, f.operator);
    expect(denied.statusCode).toBe(403);
    expect(await auditCount('complaint.denied', id)).toBe(1);
    expect((await patch(id, { status: 'closed', resolution: 'Closed after follow-up' }, f.admin)).json().complaint.status).toBe('closed');
    const after = await patch(id, { status: 'open' }, f.admin);
    expect(after.statusCode).toBe(409);
    expect(after.json().error).toBe('invalid_transition');
  });

  it('a resolved complaint can be reopened, which clears the resolved time', async () => {
    const id = (await complaint()).json().complaint.id as string;
    await patch(id, { status: 'resolved', resolution: 'Sorted out by phone' });
    const reopened = await patch(id, { status: 'investigating' });
    expect(reopened.json().complaint).toMatchObject({ status: 'investigating', resolvedAt: null });
  });

  it('the database refuses a resolved complaint without a resolution', async () => {
    const id = (await complaint()).json().complaint.id as string;
    await expect(t.db.query(`UPDATE complaints SET status = 'resolved' WHERE id = $1`, [id])).rejects.toThrow(/check/i);
  });

  it('assignment is limited to members; notes and changes build a history; lists filter', async () => {
    const id = (await complaint({ subject: 'Assign me' })).json().complaint.id as string;
    const foreign = (await t.db.query(`SELECT id FROM users WHERE email = 'owner@other.demo'`)).rows[0].id;
    expect((await patch(id, { assignedTo: foreign })).statusCode).toBe(400);
    const ok = await patch(id, { assignedTo: f.adminId, severity: 'low' });
    expect(ok.json().complaint).toMatchObject({ assigneeName: 'admin', severity: 'low' });
    const noted = await f.call('POST', f.api(`/complaints/${id}/notes`), f.operator, { note: 'Called the customer, no answer' });
    expect(noted.json().history.map((h: { event: string }) => h.event)).toEqual(['complaint.note', 'complaint.severity', 'complaint.assigned', 'complaint.created']);
    const mine = (await f.call('GET', f.api(`/complaints?assignedTo=${f.adminId}`), f.viewer)).json().complaints;
    expect(mine.map((c: { id: string }) => c.id)).toContain(id);
    const open = (await f.call('GET', f.api('/complaints?open=true'), f.viewer)).json().complaints;
    expect(open.every((c: { open: boolean }) => c.open)).toBe(true);
    expect((await f.call('GET', `/api/w/${f.otherWs}/complaints/${id}`, f.other)).statusCode).toBe(404);
    expect((await f.call('GET', `/api/w/${f.otherWs}/complaints`, f.other)).json().complaints).toEqual([]);
    expect((await f.call('POST', `/api/w/${f.otherWs}/complaints/${id}/notes`, f.other, { note: 'sneaky' })).statusCode).toBe(404);
  });
});
