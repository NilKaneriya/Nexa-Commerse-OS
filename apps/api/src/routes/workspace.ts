import { pingN8n } from '../adapters/workflowEngine.js';
import { wsOf, type RouteContext } from '../app.js';
import { leadsSummary } from '../services/leads.js';
import { marketingSummary } from '../services/marketing.js';
import { operationsSummary } from '../services/operations.js';
import { listRuns } from '../services/workflows.js';

/** Modules that are planned but not built yet. Reported honestly instead of showing fake numbers. */
const PLANNED_MODULES: { key: string; name: string; phase: number }[] = [];

export function registerWorkspaceRoutes({ app, deps: { db, config }, requireWorkspace }: RouteContext): void {
  app.get('/api/health', async () => {
    let dbOk = false;
    try { await db.query('SELECT 1'); dbOk = true; } catch { /* reported below */ }
    const n8n = await pingN8n(config.N8N_BASE_URL);
    return { status: dbOk ? 'ok' : 'degraded', database: dbOk ? 'up' : 'down', n8n: n8n ? 'up' : 'down', time: new Date().toISOString() };
  });

  app.get('/api/w/:workspaceId/overview', { preHandler: requireWorkspace('read') }, async (req) => {
    const { id: ws, actor } = wsOf(req);
    const [crm, marketing, operations] = await Promise.all([leadsSummary(db, ws, actor.userId!), marketingSummary(db, ws), operationsSummary(db, ws)]);
    const [byStatus, top, gaps, runs, integrations] = await Promise.all([
      db.query<{ status: string; n: number }>('SELECT status, count(*) AS n FROM products WHERE workspace_id = $1 AND archived_at IS NULL GROUP BY status', [ws]),
      db.query(
        `SELECT p.id, p.sku, p.name, s.total, s.band, s.confidence FROM products p
         JOIN LATERAL (SELECT total, band, confidence FROM product_scores s WHERE s.workspace_id = p.workspace_id AND s.product_id = p.id
                       ORDER BY computed_at DESC LIMIT 1) s ON true
         WHERE p.workspace_id = $1 AND p.archived_at IS NULL ORDER BY s.total DESC LIMIT 5`, [ws]),
      db.query(
        `SELECT p.id, p.sku, p.name,
           NOT EXISTS (SELECT 1 FROM supplier_quotes q WHERE q.workspace_id = p.workspace_id AND q.product_id = p.id) AS missing_quote,
           NOT EXISTS (SELECT 1 FROM product_evidence e WHERE e.workspace_id = p.workspace_id AND e.product_id = p.id) AS missing_evidence
         FROM products p WHERE p.workspace_id = $1 AND p.archived_at IS NULL AND p.status NOT IN ('rejected') ORDER BY p.created_at DESC`, [ws]),
      listRuns(db, ws, 5),
      db.query('SELECT provider, mode, status, details FROM integration_status WHERE workspace_id = $1 ORDER BY provider', [ws]),
    ]);

    const alerts: { severity: string; message: string; productId: string; href?: string }[] = gaps.rows.flatMap((r) => [
      ...(r.missing_quote ? [{ severity: 'warning', message: `${r.name} (${r.sku}) has no supplier quote`, productId: r.id as string }] : []),
      ...(r.missing_evidence ? [{ severity: 'info', message: `${r.name} (${r.sku}) has no demand evidence`, productId: r.id as string }] : []),
    ]);
    for (const run of runs.filter((r) => r.status === 'failed')) {
      alerts.push({ severity: 'error', message: `Workflow "${run.workflowKey}" failed: ${run.error ?? 'unknown error'}`, productId: '' });
    }

    if (crm.followUpsOverdue > 0) alerts.push({ severity: 'warning', message: `${crm.followUpsOverdue} follow-up(s) are overdue`, productId: '', href: '/follow-ups' });
    if ((marketing.byStatus.pending_approval ?? 0) > 0) alerts.push({ severity: 'warning', message: `${marketing.byStatus.pending_approval} campaign(s) are waiting for approval`, productId: '', href: '/campaigns?status=pending_approval' });
    if (operations.inventory.outOfStock > 0) alerts.push({ severity: 'warning', message: `${operations.inventory.outOfStock} product(s) are out of stock`, productId: '', href: '/inventory?low=1' });
    else if (operations.inventory.lowStock > 0) alerts.push({ severity: 'warning', message: `${operations.inventory.lowStock} product(s) are low on stock`, productId: '', href: '/inventory?low=1' });
    if (operations.fulfilment.delayed > 0) alerts.push({ severity: 'warning', message: `${operations.fulfilment.delayed} shipment(s) are delayed`, productId: '', href: '/fulfilment' });
    if (operations.fulfilment.exceptions > 0) alerts.push({ severity: 'error', message: `${operations.fulfilment.exceptions} shipment(s) have a delivery exception`, productId: '', href: '/fulfilment' });
    if (operations.orders.awaitingAction > 0) alerts.push({ severity: 'warning', message: `${operations.orders.awaitingAction} order(s) are waiting for action`, productId: '', href: '/orders' });
    if (operations.complaints.overdue > 0) alerts.push({ severity: 'warning', message: `${operations.complaints.overdue} complaint(s) have been open for more than ${operations.thresholds.complaintHours} hours`, productId: '', href: '/returns' });
    if (operations.returns.awaitingDecision > 0) alerts.push({ severity: 'info', message: `${operations.returns.awaitingDecision} return(s) are waiting for a decision`, productId: '', href: '/returns' });
    if (crm.needsHuman > 0) alerts.push({ severity: 'warning', message: `${crm.needsHuman} conversation(s) need a person to reply`, productId: '', href: '/inbox' });

    // If the daily schedule has run before but has gone quiet, say so: n8n may be stopped.
    const sched = await db.query<{ started_at: string }>(
      `SELECT started_at FROM workflow_runs WHERE workspace_id = $1 AND idempotency_key LIKE 'scheduled-%'
       ORDER BY started_at DESC LIMIT 1`, [ws]);
    if (sched.rows[0] && Date.now() - new Date(sched.rows[0].started_at).getTime() > 36 * 3_600_000) {
      alerts.push({ severity: 'warning', message: 'The daily score refresh has not run for over 36 hours. Check that n8n is running.', productId: '' });
    }

    return {
      products: {
        total: byStatus.rows.reduce((s, r) => s + r.n, 0),
        byStatus: Object.fromEntries(byStatus.rows.map((r) => [r.status, r.n])),
        topScored: top.rows.map((r) => ({ id: r.id as string, sku: r.sku as string, name: r.name as string, total: r.total as number, band: r.band as string, confidence: r.confidence as number })),
      },
      crm,
      marketing,
      operations,
      automation: { recentRuns: runs },
      integrations: integrations.rows,
      alerts,
      plannedModules: PLANNED_MODULES,
    };
  });

  app.get('/api/w/:workspaceId/settings', { preHandler: requireWorkspace('read') }, async (req) => {
    const { id: ws, role } = wsOf(req);
    const [workspace, members, integrations] = await Promise.all([
      db.query('SELECT id, name, slug, currency, timezone FROM workspaces WHERE id = $1', [ws]),
      db.query(`SELECT u.id, u.email, u.display_name, m.role FROM memberships m JOIN users u ON u.id = m.user_id
                WHERE m.workspace_id = $1 ORDER BY m.created_at`, [ws]),
      db.query('SELECT provider, mode, status, details FROM integration_status WHERE workspace_id = $1 ORDER BY provider', [ws]),
    ]);
    return {
      workspace: workspace.rows[0],
      yourRole: role,
      members: members.rows.map((m) => ({ id: m.id as string, email: m.email as string, displayName: m.display_name as string, role: m.role as string })),
      integrations: integrations.rows,
    };
  });

  app.get('/api/w/:workspaceId/audit', { preHandler: requireWorkspace('admin') }, async (req) => {
    const { id: ws } = wsOf(req);
    const { rows } = await db.query(
      `SELECT id, actor_type, actor_user_id, action, entity_type, entity_id, metadata, created_at FROM audit_events
       WHERE workspace_id = $1 ORDER BY id DESC LIMIT 100`, [ws]);
    return { events: rows };
  });
}
