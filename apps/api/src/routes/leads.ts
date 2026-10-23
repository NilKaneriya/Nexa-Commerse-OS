import { assignInput, leadInput, leadPatch, noteInput, stageChange, taskInput, taskPatch } from '@nexa/shared';
import { z } from 'zod';
import { wsOf, type RouteContext } from '../app.js';
import {
  addNote, assignLead, changeStage, createLead, createTask, entityHistory, findDuplicates, getLeadDetail, leadsSummary,
  listLeads, listMembers, listNotifications, listTasksFor, markNotificationsRead, norms, patchTask, updateLead,
} from '../services/leads.js';

const idParam = z.object({ id: z.string().uuid() });
const listQuery = z.object({
  stage: z.enum(['new', 'contacted', 'qualified', 'proposal', 'won', 'lost']).optional(),
  source: z.string().max(40).optional(),
  assignee: z.string().max(40).optional(),
  q: z.string().trim().max(100).optional(),
});
const dupQuery = z.object({ phone: z.string().max(40).optional(), email: z.string().max(254).optional(), excludeId: z.string().uuid().optional() });
const taskQuery = z.object({ status: z.enum(['open', 'done', 'all']).default('open'), assignee: z.enum(['me', 'all']).default('all') });

export function registerLeadRoutes({ app, deps: { db }, requireWorkspace }: RouteContext): void {
  const read = { preHandler: requireWorkspace('read') };
  const write = { preHandler: requireWorkspace('write') };
  const base = '/api/w/:workspaceId';

  app.get(`${base}/members`, read, async (req) => ({ members: await listMembers(db, wsOf(req).id) }));
  app.get(`${base}/crm/summary`, read, async (req) => {
    const { id, actor } = wsOf(req);
    return leadsSummary(db, id, actor.userId!);
  });

  app.get(`${base}/leads`, read, async (req) => {
    const { id, actor } = wsOf(req);
    return { leads: await listLeads(db, id, listQuery.parse(req.query), actor.userId!) };
  });
  app.post(`${base}/leads`, write, async (req, reply) => {
    const { id, actor } = wsOf(req);
    return reply.status(201).send(await createLead(db, id, leadInput.parse(req.body), actor));
  });

  // Registered before /leads/:id so "duplicates" is not parsed as an id. Used for the live warning in the capture form.
  app.get(`${base}/leads/duplicates`, read, async (req) => {
    const { id } = wsOf(req);
    const q = dupQuery.parse(req.query);
    const { phoneNorm, emailNorm } = norms(q.phone, q.email);
    return { duplicates: await findDuplicates(db, id, phoneNorm, emailNorm, q.excludeId) };
  });

  app.get(`${base}/leads/:id`, read, async (req) => getLeadDetail(db, wsOf(req).id, idParam.parse(req.params).id));
  app.get(`${base}/leads/:id/history`, read, async (req) => {
    const { id: ws } = wsOf(req);
    const { id } = idParam.parse(req.params);
    await getLeadDetail(db, ws, id); // 404 for leads in other workspaces
    return { events: await entityHistory(db, ws, 'lead', id) };
  });
  app.patch(`${base}/leads/:id`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return updateLead(db, ws, idParam.parse(req.params).id, leadPatch.parse(req.body), actor);
  });
  app.post(`${base}/leads/:id/stage`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    const body = stageChange.parse(req.body);
    return changeStage(db, ws, idParam.parse(req.params).id, body.stage, body.lostReason, actor);
  });
  app.post(`${base}/leads/:id/assign`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return assignLead(db, ws, idParam.parse(req.params).id, assignInput.parse(req.body).userId, actor);
  });
  app.post(`${base}/leads/:id/notes`, write, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send(await addNote(db, ws, idParam.parse(req.params).id, noteInput.parse(req.body).body, actor));
  });
  app.post(`${base}/leads/:id/tasks`, write, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send(await createTask(db, ws, idParam.parse(req.params).id, taskInput.parse(req.body), actor));
  });

  app.get(`${base}/tasks`, read, async (req) => {
    const { id, actor } = wsOf(req);
    const q = taskQuery.parse(req.query);
    return { tasks: await listTasksFor(db, id, { status: q.status, assignee: q.assignee, currentUserId: actor.userId }) };
  });
  app.patch(`${base}/tasks/:id`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return patchTask(db, ws, idParam.parse(req.params).id, taskPatch.parse(req.body), actor);
  });

  app.get(`${base}/notifications`, read, async (req) => {
    const { id, actor } = wsOf(req);
    return { notifications: await listNotifications(db, id, actor.userId!) };
  });
  app.post(`${base}/notifications/read-all`, read, async (req) => {
    const { id, actor } = wsOf(req);
    return markNotificationsRead(db, id, actor.userId!);
  });
  app.post(`${base}/notifications/:id/read`, read, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return markNotificationsRead(db, ws, actor.userId!, idParam.parse(req.params).id);
  });
}
