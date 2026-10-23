import { approveDraftInput, handoffInput, newDemoConversation, sendMessageInput, simulateInbound as simulateInboundInput } from '@nexa/shared';
import { z } from 'zod';
import { wsOf, type RouteContext } from '../app.js';
import { entityHistory } from '../services/leads.js';
import {
  approveDraft, generateDraft, getConversation, leadFromConversation, listConversations, rejectDraft, requestHuman,
  returnToAssistant, sendDirect, setConversationClosed, simulateInbound, simulateNewConversation, takeOver,
} from '../services/inbox.js';

const idParam = z.object({ id: z.string().uuid() });
const listQuery = z.object({ status: z.enum(['open', 'needs_human', 'closed', 'all']).default('open'), q: z.string().trim().max(100).optional() });

export function registerInboxRoutes({ app, deps, requireWorkspace }: RouteContext): void {
  const { db } = deps;
  const inbox = { db, channels: deps.channels, drafts: deps.drafts };
  const read = { preHandler: requireWorkspace('read') };
  const write = { preHandler: requireWorkspace('write') };
  const base = '/api/w/:workspaceId';

  app.get(`${base}/conversations`, read, async (req) => {
    const q = listQuery.parse(req.query);
    return { conversations: await listConversations(db, wsOf(req).id, q) };
  });
  app.get(`${base}/conversations/:id`, read, async (req) => getConversation(db, wsOf(req).id, idParam.parse(req.params).id));
  app.get(`${base}/conversations/:id/history`, read, async (req) => {
    const { id: ws } = wsOf(req);
    const { id } = idParam.parse(req.params);
    await getConversation(db, ws, id); // 404 for other workspaces
    return { events: await entityHistory(db, ws, 'conversation', id) };
  });

  // Demo mode: pretend a customer wrote to us. Real providers will call the same ingest path from a webhook.
  app.post(`${base}/conversations/demo`, write, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send(await simulateNewConversation(db, ws, newDemoConversation.parse(req.body), actor));
  });
  app.post(`${base}/conversations/:id/simulate-inbound`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return simulateInbound(db, ws, idParam.parse(req.params).id, simulateInboundInput.parse(req.body).text, actor);
  });

  app.post(`${base}/conversations/:id/take-over`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return takeOver(db, ws, idParam.parse(req.params).id, handoffInput.parse(req.body ?? {}).reason, actor);
  });
  app.post(`${base}/conversations/:id/request-human`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return requestHuman(db, ws, idParam.parse(req.params).id, handoffInput.parse(req.body ?? {}).reason, actor);
  });
  app.post(`${base}/conversations/:id/return-to-assistant`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return returnToAssistant(db, ws, idParam.parse(req.params).id, actor);
  });
  app.post(`${base}/conversations/:id/close`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return setConversationClosed(db, ws, idParam.parse(req.params).id, true, actor);
  });
  app.post(`${base}/conversations/:id/reopen`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return setConversationClosed(db, ws, idParam.parse(req.params).id, false, actor);
  });
  app.post(`${base}/conversations/:id/lead`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return leadFromConversation(db, ws, idParam.parse(req.params).id, actor);
  });

  app.post(`${base}/conversations/:id/draft`, write, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send(await generateDraft(inbox, ws, idParam.parse(req.params).id, actor));
  });
  app.post(`${base}/conversations/:id/messages`, write, async (req, reply) => {
    const { id: ws, actor, role } = wsOf(req);
    const body = sendMessageInput.parse(req.body);
    return reply.status(201).send(await sendDirect(inbox, ws, idParam.parse(req.params).id, body.text, body.overridePriceCheck, role, actor));
  });

  app.post(`${base}/drafts/:id/approve`, write, async (req) => {
    const { id: ws, actor, role } = wsOf(req);
    return approveDraft(inbox, ws, idParam.parse(req.params).id, approveDraftInput.parse(req.body ?? {}), role, actor);
  });
  app.post(`${base}/drafts/:id/reject`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return rejectDraft(db, ws, idParam.parse(req.params).id, actor);
  });
}
