import { loadConfig } from '../config.js';
import { createPool } from './pool.js';
import { seedDemo } from './seed.js';
import { seedCrmDemo } from './seedCrm.js';
import { seedMarketingDemo } from './seedMarketing.js';
import { seedOpsDemo } from './seedOps.js';

const config = loadConfig();
if (config.NODE_ENV === 'production') {
  console.error('Refusing to seed demo data in production.');
  process.exit(1);
}
const password = process.env.SEED_PASSWORD ?? 'ChangeMe-Demo-123';
const db = createPool(config.DATABASE_URL);
try {
  const r = await seedDemo(db, password);
  console.log(r.created ? 'Demo data created.' : 'Demo workspace already exists; users and integrations re-checked.');
  const crm = await seedCrmDemo(db, r);
  console.log(crm.created ? 'Demo leads, follow-ups and conversations created.' : 'Demo leads already exist; nothing added.');
  const mk = await seedMarketingDemo(db, r);
  console.log(mk.created ? 'Demo campaigns and simulated metrics created.' : 'Demo campaigns already exist; nothing added.');
  const ops = await seedOpsDemo(db, r);
  console.log(ops.created ? 'Demo stock, orders, shipments, returns and complaints created.' : 'Demo orders already exist; nothing added.');
  console.log(`Sign in with owner@nexa.demo / ${password} (dev only).`);
} finally {
  await db.end();
}
