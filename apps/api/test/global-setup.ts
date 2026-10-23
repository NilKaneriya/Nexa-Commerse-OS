import EmbeddedPostgres from 'embedded-postgres';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PORT = 54329;
let pg: EmbeddedPostgres | undefined;
let dir = '';

/** Starts a throwaway real PostgreSQL for the whole test run. Each test file gets its own database. */
export async function setup(): Promise<void> {
  dir = mkdtempSync(path.join(tmpdir(), 'nexa-test-pg-'));
  // fsync/synchronous_commit off: the data is disposable and Windows fsync makes tests very slow.
  pg = new EmbeddedPostgres({
    databaseDir: dir, user: 'nexa', password: 'test', port: PORT, persistent: false,
    postgresFlags: ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'],
  });
  await pg.initialise();
  await pg.start();
  process.env.TEST_PG_ADMIN_URL = `postgres://nexa:test@localhost:${PORT}/postgres`;
}

export async function teardown(): Promise<void> {
  await pg?.stop();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    // Windows may still hold a handle for a moment; the OS temp folder is cleaned up eventually.
  }
}
