// Runs a real PostgreSQL (embedded-postgres binaries from npm) so Docker is not required for local dev.
// Data persists in .data/postgres. Stop with Ctrl+C.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import path from 'node:path';

const port = Number(process.env.DEV_DB_PORT ?? 5432);
const databaseDir = path.resolve('.data/postgres');
const fresh = !existsSync(path.join(databaseDir, 'PG_VERSION'));

const pg = new EmbeddedPostgres({ databaseDir, user: 'nexa', password: 'nexa_dev_password', port, persistent: true });
if (fresh) await pg.initialise();
await pg.start();
if (fresh) await pg.createDatabase('nexa');
console.log(`PostgreSQL ready on localhost:${port} (db "nexa", user "nexa"). Press Ctrl+C to stop.`);

const stop = async () => { await pg.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
