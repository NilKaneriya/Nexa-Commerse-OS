import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { wsOf, type RouteContext } from '../app.js';
import { badRequest, unauthorized } from '../errors.js';
import { completeFollowUpRun, startFollowUpReminders } from '../services/followups.js';
import { completeMetricsRun, startMetricsRefresh } from '../services/marketingMetrics.js';
import { completeDailySummaryRun, completeOpsAlertsRun, startDailySummary, startOpsAlerts } from '../services/operations.js';
import { SCHEDULE_DESCRIPTION, WORKFLOW_CATALOGUE, completeRescoreRun, failRun, listRuns, startScheduledRescore, triggerWorkflow } from '../services/workflows.js';

const runParam = z.object({ runId: z.string().uuid() });
const keyParam = z.object({ key: z.string().min(1).max(60) });

export function registerAutomationRoutes({ app, deps: { db, config, engine, marketing }, requireWorkspace }: RouteContext): void {
  const base = '/api/w/:workspaceId/automation';

  app.get(`${base}/workflows`, { preHandler: requireWorkspace('read') }, async (req) => ({
    engine: engine.name,
    workflows: WORKFLOW_CATALOGUE,
    schedule: SCHEDULE_DESCRIPTION,
    runs: await listRuns(db, wsOf(req).id, z.coerce.number().int().min(1).max(200).default(25).parse((req.query as { limit?: string }).limit)),
  }));

  app.post(`${base}/workflows/:key/run`, { preHandler: requireWorkspace('admin') }, async (req, reply) => {
    const { key } = keyParam.parse(req.params);
    const { id: ws, actor } = wsOf(req);
    // The client supplies the idempotency key so a double-click or retry cannot fire two runs.
    const idem = z.string().min(8).max(100).safeParse(req.headers['idempotency-key']);
    if (!idem.success) throw badRequest('Idempotency-Key header (8-100 chars) is required');
    const out = await triggerWorkflow({ db, engine, tokenSecret: config.N8N_SERVICE_KEY, apiBaseUrl: config.API_PUBLIC_URL }, ws, key, idem.data, actor);
    return reply.status(out.reused ? 200 : 202).send(out);
  });

  // ---- service callbacks (called by n8n with a per-run token) ----
  const token = (req: { headers: Record<string, unknown> }) => {
    const t = req.headers['x-run-token'];
    return typeof t === 'string' ? t : undefined;
  };

  app.post('/api/service/runs/:runId/product-rescore', async (req) => {
    const { runId } = runParam.parse(req.params);
    return { run: await completeRescoreRun(db, config.N8N_SERVICE_KEY, runId, token(req), (msg, err) => req.log.error({ err }, msg)) };
  });

  /** Only the scheduler key opens the schedule endpoints, and they can do nothing except open due runs. */
  const assertSchedulerKey = (req: { headers: Record<string, unknown> }) => {
    const given = Buffer.from(typeof req.headers['x-scheduler-key'] === 'string' ? req.headers['x-scheduler-key'] : '');
    const expected = Buffer.from(config.N8N_SCHEDULER_KEY);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw unauthorized('Invalid scheduler key');
  };
  const scheduleDeps = { db, tokenSecret: config.N8N_SERVICE_KEY, apiBaseUrl: config.API_PUBLIC_URL };

  app.post('/api/service/schedules/product-rescore/start', async (req) => {
    assertSchedulerKey(req);
    return startScheduledRescore(scheduleDeps);
  });

  app.post('/api/service/schedules/follow-up-reminders/start', async (req) => {
    assertSchedulerKey(req);
    return startFollowUpReminders(scheduleDeps);
  });

  app.post('/api/service/schedules/campaign-metrics/start', async (req) => {
    assertSchedulerKey(req);
    return startMetricsRefresh(scheduleDeps);
  });

  app.post('/api/service/runs/:runId/campaign-metrics', async (req) => {
    const { runId } = runParam.parse(req.params);
    return { run: await completeMetricsRun({ db, providers: marketing }, config.N8N_SERVICE_KEY, runId, token(req), (msg, err) => req.log.error({ err }, msg)) };
  });

  app.post('/api/service/schedules/ops-alerts/start', async (req) => {
    assertSchedulerKey(req);
    return startOpsAlerts(scheduleDeps);
  });

  app.post('/api/service/schedules/ops-daily-summary/start', async (req) => {
    assertSchedulerKey(req);
    return startDailySummary(scheduleDeps);
  });

  app.post('/api/service/runs/:runId/ops-alerts', async (req) => {
    const { runId } = runParam.parse(req.params);
    return { run: await completeOpsAlertsRun(db, config.N8N_SERVICE_KEY, runId, token(req), (msg, err) => req.log.error({ err }, msg)) };
  });

  app.post('/api/service/runs/:runId/ops-daily-summary', async (req) => {
    const { runId } = runParam.parse(req.params);
    return { run: await completeDailySummaryRun(db, config.N8N_SERVICE_KEY, runId, token(req), (msg, err) => req.log.error({ err }, msg)) };
  });

  app.post('/api/service/runs/:runId/follow-up-reminders', async (req) => {
    const { runId } = runParam.parse(req.params);
    return { run: await completeFollowUpRun(db, config.N8N_SERVICE_KEY, runId, token(req), (msg, err) => req.log.error({ err }, msg)) };
  });

  app.post('/api/service/runs/:runId/fail', async (req) => {
    const { runId } = runParam.parse(req.params);
    const body = z.object({ message: z.string().max(500).default('Workflow reported a failure') }).parse(req.body ?? {});
    return { run: await failRun(db, config.N8N_SERVICE_KEY, runId, token(req), body.message) };
  });
}
