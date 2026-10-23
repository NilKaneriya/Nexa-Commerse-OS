import { z } from 'zod';
import { wsOf, type RouteContext } from '../app.js';
import { listIntegrations, testIntegration } from '../services/integrations.js';
import { quoteComparison, salesReport } from '../services/salesInsights.js';
import { getWorkflow } from '../services/workflowStatus.js';

const idParam = z.object({ id: z.string().uuid() });
const providerParam = z.object({ provider: z.string().min(1).max(40) });
const daysQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });
const quotesQuery = z.object({ productId: z.string().uuid().optional(), supplierId: z.string().uuid().optional() });

export function registerInsightsRoutes({ app, deps, requireWorkspace }: RouteContext): void {
  const { db } = deps;
  const read = { preHandler: requireWorkspace('read') };
  const admin = { preHandler: requireWorkspace('admin') };
  const base = '/api/w/:workspaceId';
  const integ = { db, ops: deps.ops, marketing: deps.marketing, n8nProbe: deps.n8nProbe };

  app.get(`${base}/workflow`, read, async (req) => { const { id, actor } = wsOf(req); return getWorkflow(db, id, actor.userId!); });
  app.get(`${base}/products/:id/workflow`, read, async (req) => { const { id: ws, actor } = wsOf(req); return getWorkflow(db, ws, actor.userId!, idParam.parse(req.params).id); });

  app.get(`${base}/integrations`, read, async (req) => ({ integrations: await listIntegrations(integ, wsOf(req).id) }));
  app.post(`${base}/integrations/:provider/test`, admin, async (req) => {
    const { id, actor } = wsOf(req);
    return testIntegration(integ, id, providerParam.parse(req.params).provider, actor);
  });

  app.get(`${base}/quotes`, read, async (req) => ({ quotes: await quoteComparison(db, wsOf(req).id, quotesQuery.parse(req.query)) }));
  app.get(`${base}/sales/report`, read, async (req) => salesReport(db, wsOf(req).id, daysQuery.parse(req.query).days));
}
