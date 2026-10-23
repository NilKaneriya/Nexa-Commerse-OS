import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import { roleSchema, type Role } from '@nexa/shared';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { MockCampaignPlanner, type CampaignPlannerProvider } from './adapters/campaignPlanner.js';
import { MarketingProviderRegistry, type MetaConfig } from './adapters/marketingProvider.js';
import { ChannelRegistry } from './adapters/messagingChannel.js';
import { MockGroundedDraftProvider, type ReplyDraftProvider } from './adapters/replyDraft.js';
import { OpsProviderRegistry, type LiveProviderConfig } from './adapters/opsProviders.js';
import { N8nWebhookEngine, pingN8n, type WorkflowEngine } from './adapters/workflowEngine.js';
import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import { HttpError, forbidden, notFound, unauthorized } from './errors.js';
import type { Actor } from './services/audit.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAutomationRoutes } from './routes/automation.js';
import { registerInsightsRoutes } from './routes/insights.js';
import { registerInboxRoutes } from './routes/inbox.js';
import { registerLeadRoutes } from './routes/leads.js';
import { registerMarketingRoutes } from './routes/marketing.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerProductRoutes } from './routes/products.js';
import { registerWorkspaceRoutes } from './routes/workspace.js';

export interface AppDeps {
  config: Config;
  db: Db;
  engine?: WorkflowEngine;
  /** Messaging providers. Defaults to the mock channel: nothing is ever sent to a real customer. */
  channels?: ChannelRegistry;
  drafts?: ReplyDraftProvider;
  /** Advertising providers. Defaults to the mock: nothing is ever published or spent. */
  marketing?: MarketingProviderRegistry;
  planner?: CampaignPlannerProvider;
  /** Shipping, payment and store providers. Defaults to mocks: nothing is ever booked, charged or imported for real. */
  ops?: OpsProviderRegistry;
  /** Health check for n8n. Defaults to pinging N8N_BASE_URL/healthz. Injectable so tests need no n8n. */
  n8nProbe?: () => Promise<boolean>;
}

export interface WorkspaceContext {
  id: string;
  role: Role;
  actor: Actor;
}

declare module 'fastify' {
  interface FastifyRequest {
    ws?: WorkspaceContext;
  }
}
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string };
    user: { sub: string };
  }
}

export type Permission = 'read' | 'write' | 'admin';
const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3, owner: 4 };
const NEEDS: Record<Permission, number> = { read: 1, write: 2, admin: 3 };
export const can = (role: Role, p: Permission): boolean => RANK[role] >= NEEDS[p];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db } = deps;
  const engine = deps.engine ?? new N8nWebhookEngine(config.N8N_BASE_URL);
  const channels = deps.channels ?? new ChannelRegistry();
  const drafts = deps.drafts ?? new MockGroundedDraftProvider();
  const metaConfig: MetaConfig | null = config.META_ACCESS_TOKEN || config.META_APP_ID
    ? { appId: config.META_APP_ID, appSecret: config.META_APP_SECRET, accessToken: config.META_ACCESS_TOKEN, adAccountId: config.META_AD_ACCOUNT_ID, pageId: config.META_PAGE_ID }
    : null;
  const marketing = deps.marketing ?? new MarketingProviderRegistry(undefined, metaConfig);
  const planner = deps.planner ?? new MockCampaignPlanner();
  const opsConfig: LiveProviderConfig | null = config.CARRIER_API_KEY || config.PAYMENT_SECRET_KEY || config.STORE_ACCESS_TOKEN || config.CARRIER_ACCOUNT || config.STORE_URL
    ? { carrierApiKey: config.CARRIER_API_KEY, carrierAccount: config.CARRIER_ACCOUNT, paymentSecretKey: config.PAYMENT_SECRET_KEY, storeUrl: config.STORE_URL, storeAccessToken: config.STORE_ACCESS_TOKEN }
    : null;
  const n8nProbe = deps.n8nProbe ?? (() => pingN8n(config.N8N_BASE_URL));
  const ops = deps.ops ?? new OpsProviderRegistry(undefined, undefined, undefined, opsConfig);

  const app = Fastify({
    logger: config.NODE_ENV === 'test' ? false : {
      level: config.LOG_LEVEL,
      redact: ['req.headers.authorization', 'req.headers["x-run-token"]', 'req.headers["x-scheduler-key"]'],
    },
    genReqId: () => randomUUID(),
    bodyLimit: 256 * 1024,
  });

  await app.register(cors, { origin: config.WEB_ORIGIN.split(','), credentials: false });
  await app.register(jwt, { secret: config.JWT_SECRET, sign: { expiresIn: '12h' } });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: 'validation_error', message: 'Invalid request',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal_error', message: 'Something went wrong', requestId: req.id });
  });

  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'not_found', message: 'Route not found' }));

  /** Authenticates the user and checks workspace membership against the database on every request. */
  const requireWorkspace = (permission: Permission) => async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw unauthorized();
    }
    const wsId = (req.params as { workspaceId?: string }).workspaceId ?? '';
    if (!UUID_RE.test(wsId)) throw notFound('Workspace');
    const { rows } = await db.query<{ role: string; is_active: boolean }>(
      `SELECT m.role, u.is_active FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = $1 AND m.user_id = $2`, [wsId, req.user.sub]);
    // Same response for "no such workspace" and "not a member": do not reveal which workspaces exist.
    if (!rows[0] || !rows[0].is_active) throw notFound('Workspace');
    const role = roleSchema.parse(rows[0].role);
    if (!can(role, permission)) throw forbidden();
    req.ws = { id: wsId, role, actor: { type: 'user', userId: req.user.sub } };
  };

  const ctx = { app, deps: { config, db, engine, channels, drafts, marketing, planner, ops, n8nProbe }, requireWorkspace };
  registerAuthRoutes(ctx);
  registerWorkspaceRoutes(ctx);
  registerProductRoutes(ctx);
  registerLeadRoutes(ctx);
  registerInboxRoutes(ctx);
  registerMarketingRoutes(ctx);
  registerOrderRoutes(ctx);
  registerAutomationRoutes(ctx);
  registerInsightsRoutes(ctx);
  return app;
}

export type RouteContext = {
  app: FastifyInstance;
  deps: { config: Config; db: Db; engine: WorkflowEngine; channels: ChannelRegistry; drafts: ReplyDraftProvider; marketing: MarketingProviderRegistry; planner: CampaignPlannerProvider; ops: OpsProviderRegistry; n8nProbe: () => Promise<boolean> };
  requireWorkspace: (p: Permission) => (req: FastifyRequest) => Promise<void>;
};

export const wsOf = (req: FastifyRequest): WorkspaceContext => {
  if (!req.ws) throw unauthorized();
  return req.ws;
};
