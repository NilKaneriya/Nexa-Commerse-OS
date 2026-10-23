import pg from 'pg';

// numeric -> JS number (money amounts here stay well inside double precision).
pg.types.setTypeParser(1700, (v) => parseFloat(v));
// int8 (count(*), bigserial) -> number.
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
// date -> 'YYYY-MM-DD' string, not a timezone-shifted Date.
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.Pool;

export function createPool(connectionString: string): Db {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function withTx<T>(db: Db, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
