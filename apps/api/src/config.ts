import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  /** HMAC secret used to sign the per-run callback tokens handed to n8n. n8n never stores it. */
  N8N_SERVICE_KEY: z.string().min(24, 'N8N_SERVICE_KEY must be at least 24 characters'),
  /** Standing key for the n8n schedule to open daily runs. It can only call the schedule-start endpoint. */
  N8N_SCHEDULER_KEY: z.string().min(24, 'N8N_SCHEDULER_KEY must be at least 24 characters'),
  N8N_BASE_URL: z.string().url().default('http://127.0.0.1:5678'),
  /** Base URL n8n uses to reach this API (n8n runs outside the API process). */
  API_PUBLIC_URL: z.string().url().default('http://127.0.0.1:4000'),
  WEB_ORIGIN: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.string().default('info'),
  // Optional Meta Marketing API credentials. Never required for development. Even when all are set, this build does not
  // publish or spend: the Meta adapter refuses every call (see docs/INTEGRATIONS.md).
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_ACCESS_TOKEN: z.string().optional(),
  META_AD_ACCOUNT_ID: z.string().optional(),
  META_PAGE_ID: z.string().optional(),
  // Optional credentials for future shipping, payment and store adapters. Never required for development. Even when set, this
  // build books, charges and imports nothing real: the live adapters refuse every call (see docs/INTEGRATIONS.md).
  CARRIER_API_KEY: z.string().optional(),
  CARRIER_ACCOUNT: z.string().optional(),
  PAYMENT_SECRET_KEY: z.string().optional(),
  STORE_URL: z.string().optional(),
  STORE_ACCESS_TOKEN: z.string().optional(),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${msg}. Copy .env.example to .env and fill it in.`);
  }
  return parsed.data;
}
