import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { MarketingProviderRegistry, type MockMarketingProvider } from '../src/adapters/marketingProvider.js';
import { OpsProviderRegistry, type MockCarrier, type MockPayment, type MockStore } from '../src/adapters/opsProviders.js';
import { ChannelRegistry, type MockChannel } from '../src/adapters/messagingChannel.js';
import type { WorkflowEngine, WorkflowTriggerPayload } from '../src/adapters/workflowEngine.js';
import { hashPassword } from '../src/auth/password.js';
import type { Config } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { createPool, type Db } from '../src/db/pool.js';
import { seedDemo, type SeedResult } from '../src/db/seed.js';

export const PASSWORD = 'Test-Password-123';

export class FakeEngine implements WorkflowEngine {
  readonly name = 'fake-n8n';
  calls: { key: string; payload: WorkflowTriggerPayload }[] = [];
  failNext = false;
  async trigger(key: string, payload: WorkflowTriggerPayload): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('connection refused');
    }
    this.calls.push({ key, payload });
  }
}

export interface TestCtx {
  app: FastifyInstance;
  db: Db;
  seed: SeedResult;
  engine: FakeEngine;
  /** The mock messaging channel. Its outbox shows everything the app "sent". */
  channel: MockChannel;
  /** The mock advertising provider. Its `calls` list shows everything the app asked it to do. */
  ads: MockMarketingProvider;
  adsRegistry: MarketingProviderRegistry;
  /** Shipping, payment and store mocks. Their `calls` lists show everything the app asked them to do. */
  ops: OpsProviderRegistry;
  carrier: MockCarrier;
  payment: MockPayment;
  store: MockStore;
  config: Config;
  /** Adds a user to the demo workspace with the given role and returns their email (same test password). */
  addMember(email: string, role: 'owner' | 'admin' | 'operator' | 'viewer', workspaceId?: string): Promise<{ id: string; email: string }>;
  login(email: string): Promise<string>;
  auth(token: string): { authorization: string };
  close(): Promise<void>;
}

export async function createTestCtx(): Promise<TestCtx> {
  const dbName = `t_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const admin = new pg.Client({ connectionString: process.env.TEST_PG_ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const url = process.env.TEST_PG_ADMIN_URL!.replace(/\/postgres$/, `/${dbName}`);
  const db = createPool(url);
  await migrate(db);
  const seed = await seedDemo(db, PASSWORD);

  const config: Config = {
    NODE_ENV: 'test', API_PORT: 0, DATABASE_URL: url,
    JWT_SECRET: 'x'.repeat(40), N8N_SERVICE_KEY: 'y'.repeat(30), N8N_SCHEDULER_KEY: 's'.repeat(30),
    N8N_BASE_URL: 'http://localhost:1', API_PUBLIC_URL: 'http://localhost:4000', WEB_ORIGIN: 'http://localhost:5173', LOG_LEVEL: 'silent',
  };
  const engine = new FakeEngine();
  const channels = new ChannelRegistry();
  const adsRegistry = new MarketingProviderRegistry();
  const ops = new OpsProviderRegistry();
  const app = await buildApp({ config, db, engine, channels, marketing: adsRegistry, ops });
  await app.ready();

  return {
    app, db, seed, engine, config, channel: channels.mock, ads: adsRegistry.mock, adsRegistry, ops, carrier: ops.carrierMock, payment: ops.paymentMock, store: ops.storeMock,
    async addMember(email, role, workspaceId = seed.workspaces.demo) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id`, [email, await hashPassword(PASSWORD), email.split('@')[0]]);
      await db.query('INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,$3)', [workspaceId, rows[0]!.id, role]);
      return { id: rows[0]!.id, email };
    },
    async login(email) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD } });
      if (res.statusCode !== 200) throw new Error(`login failed for ${email}: ${res.body}`);
      return res.json().token as string;
    },
    auth: (token) => ({ authorization: `Bearer ${token}` }),
    async close() {
      await app.close();
      await db.end();
    },
  };
}
