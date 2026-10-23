import {
  adSetInput, adSetPatch, approveInput, audienceInput, audiencePatch, campaignInput, campaignPatch, creativeInput, creativePatch,
  marketingSettingsPatch, pauseInput, planRequest, rejectInput,
} from '@nexa/shared';
import { z } from 'zod';
import { wsOf, type RouteContext } from '../app.js';
import { entityHistory } from '../services/leads.js';
import {
  activateCampaign, approveCampaign, completeCampaign, createAdSet, createAudience, createCampaign, createCreative, getCampaignDetail, getSettings,
  listAudiences, listCampaigns, marketingSummary, pauseCampaign, planCampaign, rejectCampaign, resumeCampaign, setAudienceArchived, setCreativeArchived,
  submitForApproval, updateAdSet, updateAudience, updateCampaign, updateCreative, updateSettings,
} from '../services/marketing.js';
import { campaignMetrics, SIMULATED_NOTICE, workspaceReport } from '../services/marketingMetrics.js';

const idParam = z.object({ id: z.string().uuid() });
const listQuery = z.object({
  status: z.enum(['draft', 'pending_approval', 'approved', 'active', 'paused', 'completed']).optional(),
  objective: z.enum(['sales', 'leads', 'traffic', 'awareness']).optional(),
  productId: z.string().uuid().optional(),
  q: z.string().trim().max(100).optional(),
});
const daysQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });
const audienceListQuery = z.object({ archived: z.enum(['true', 'false']).default('false') });

export function registerMarketingRoutes({ app, deps, requireWorkspace }: RouteContext): void {
  const { db } = deps;
  const m = { db, providers: deps.marketing, planner: deps.planner };
  const read = { preHandler: requireWorkspace('read') };
  // 'write' is the minimum. Anything that spends money is further restricted to admins and owners inside the service,
  // where a refusal is also written to the audit trail.
  const write = { preHandler: requireWorkspace('write') };
  const base = '/api/w/:workspaceId';

  app.get(`${base}/marketing/summary`, read, async (req) => marketingSummary(db, wsOf(req).id));
  app.get(`${base}/marketing/report`, read, async (req) => workspaceReport(db, wsOf(req).id, daysQuery.parse(req.query).days));
  app.get(`${base}/marketing/provider`, read, async (req) => {
    const { rows } = await db.query<{ mode: string }>(`SELECT mode FROM integration_status WHERE workspace_id = $1 AND provider = 'meta_ads'`, [wsOf(req).id]);
    const meta = deps.marketing.metaStatus();
    return {
      mode: rows[0]?.mode ?? 'mock', provider: deps.marketing.forMode(rows[0]?.mode).name, demoMode: (rows[0]?.mode ?? 'mock') !== 'live',
      live: { ready: false, enabledInThisBuild: false, missingCredentials: meta.missing, required: meta.required },
      planner: { name: deps.planner.name, isLanguageModel: false, label: 'Rule-based planner (not an AI language model)' },
      notice: SIMULATED_NOTICE,
    };
  });

  app.get(`${base}/marketing/settings`, read, async (req) => getSettings(db, wsOf(req).id));
  app.patch(`${base}/marketing/settings`, write, async (req) => {
    const { id, role, actor } = wsOf(req);
    return updateSettings(db, id, marketingSettingsPatch.parse(req.body), role, actor);
  });

  app.post(`${base}/marketing/plan`, write, async (req) => planCampaign(m, wsOf(req).id, planRequest.parse(req.body)));

  // ---- audiences
  app.get(`${base}/audiences`, read, async (req) => ({ audiences: await listAudiences(db, wsOf(req).id, audienceListQuery.parse(req.query).archived === 'true') }));
  app.post(`${base}/audiences`, write, async (req, reply) => {
    const { id, actor } = wsOf(req);
    return reply.status(201).send(await createAudience(db, id, audienceInput.parse(req.body), actor));
  });
  app.patch(`${base}/audiences/:id`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return updateAudience(db, ws, idParam.parse(req.params).id, audiencePatch.parse(req.body), actor);
  });
  app.post(`${base}/audiences/:id/archive`, write, async (req) => { const { id: ws, actor } = wsOf(req); return setAudienceArchived(db, ws, idParam.parse(req.params).id, true, actor); });
  app.post(`${base}/audiences/:id/restore`, write, async (req) => { const { id: ws, actor } = wsOf(req); return setAudienceArchived(db, ws, idParam.parse(req.params).id, false, actor); });

  // ---- campaigns
  app.get(`${base}/campaigns`, read, async (req) => ({ campaigns: await listCampaigns(db, wsOf(req).id, listQuery.parse(req.query)) }));
  app.post(`${base}/campaigns`, write, async (req, reply) => {
    const { id, actor } = wsOf(req);
    return reply.status(201).send(await createCampaign(db, id, campaignInput.parse(req.body), actor));
  });
  app.get(`${base}/campaigns/:id`, read, async (req) => getCampaignDetail(db, wsOf(req).id, idParam.parse(req.params).id));
  app.get(`${base}/campaigns/:id/history`, read, async (req) => {
    const { id: ws } = wsOf(req);
    const { id } = idParam.parse(req.params);
    await getCampaignDetail(db, ws, id); // 404 for other workspaces
    return { events: await entityHistory(db, ws, 'campaign', id) };
  });
  app.get(`${base}/campaigns/:id/metrics`, read, async (req) => campaignMetrics(db, wsOf(req).id, idParam.parse(req.params).id, daysQuery.parse(req.query).days));
  app.patch(`${base}/campaigns/:id`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return updateCampaign(db, ws, idParam.parse(req.params).id, campaignPatch.parse(req.body), actor);
  });

  app.post(`${base}/campaigns/:id/ad-sets`, write, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send(await createAdSet(db, ws, idParam.parse(req.params).id, adSetInput.parse(req.body), actor));
  });
  app.patch(`${base}/ad-sets/:id`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return updateAdSet(db, ws, idParam.parse(req.params).id, adSetPatch.parse(req.body), actor);
  });
  app.post(`${base}/campaigns/:id/creatives`, write, async (req, reply) => {
    const { id: ws, actor } = wsOf(req);
    return reply.status(201).send(await createCreative(db, ws, idParam.parse(req.params).id, creativeInput.parse(req.body), actor));
  });
  app.patch(`${base}/creatives/:id`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return updateCreative(db, ws, idParam.parse(req.params).id, creativePatch.parse(req.body), actor);
  });
  app.post(`${base}/creatives/:id/archive`, write, async (req) => { const { id: ws, actor } = wsOf(req); return setCreativeArchived(db, ws, idParam.parse(req.params).id, true, actor); });
  app.post(`${base}/creatives/:id/restore`, write, async (req) => { const { id: ws, actor } = wsOf(req); return setCreativeArchived(db, ws, idParam.parse(req.params).id, false, actor); });

  // ---- lifecycle
  app.post(`${base}/campaigns/:id/submit`, write, async (req) => { const { id: ws, actor } = wsOf(req); return submitForApproval(db, ws, idParam.parse(req.params).id, actor); });
  app.post(`${base}/campaigns/:id/approve`, write, async (req) => {
    const { id: ws, role, actor } = wsOf(req);
    return approveCampaign(db, ws, idParam.parse(req.params).id, approveInput.parse(req.body ?? {}), role, actor);
  });
  app.post(`${base}/campaigns/:id/reject`, write, async (req) => {
    const { id: ws, role, actor } = wsOf(req);
    return rejectCampaign(db, ws, idParam.parse(req.params).id, rejectInput.parse(req.body).reason, role, actor);
  });
  app.post(`${base}/campaigns/:id/activate`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return activateCampaign(m, ws, idParam.parse(req.params).id, role, actor); });
  app.post(`${base}/campaigns/:id/pause`, write, async (req) => {
    const { id: ws, actor } = wsOf(req);
    return pauseCampaign(m, ws, idParam.parse(req.params).id, pauseInput.parse(req.body ?? {}).reason, actor);
  });
  app.post(`${base}/campaigns/:id/resume`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return resumeCampaign(m, ws, idParam.parse(req.params).id, role, actor); });
  app.post(`${base}/campaigns/:id/complete`, write, async (req) => { const { id: ws, role, actor } = wsOf(req); return completeCampaign(m, ws, idParam.parse(req.params).id, role, actor); });
}
