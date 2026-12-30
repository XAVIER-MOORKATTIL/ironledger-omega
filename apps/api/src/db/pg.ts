import pg from 'pg';
import type { PoolClient } from 'pg';
import { log } from '../logger.js';

function getPgErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}


const { Pool } = pg;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let pool: pg.Pool | null = null;

function getPool(): pg.Pool {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL unset');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
      query_timeout: 15000,
    });
    pool.on('error', () => log('error', 'pg_pool_idle_error'));
  }
  return pool;
}

export async function pingPg(): Promise<void> {
  const client = await getPool().connect();
  let broken = false;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    await client.query('SELECT 1');
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

export async function withSerializableRetry<T>(fn: (client: PoolClient) => Promise<T>, tenantId?: string, options?: { isolationLevel?: 'SERIALIZABLE' }): Promise<T> {
  const maxAttempts = 4;
  let attempt = 0;
  while (true) {
    attempt++;
    const client = await getPool().connect();
    let broken = false;
    let released = false;
    try {
      if (options?.isolationLevel === 'SERIALIZABLE') {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      } else {
        await client.query('BEGIN');
      }
      if (tenantId) {
        if (!UUID_RE.test(tenantId)) {
          throw new Error('invalid_uuid');
        }
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      }
      const result = await fn(client);
      await client.query('COMMIT');
      released = true;
      client.release(broken);
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
      const code = getPgErrorCode(err);
      const isRetryable = code === '40001' || code === '40P01';
      if (isRetryable && attempt < maxAttempts) {
        if (!released) {
          released = true;
          client.release(broken);
        }
        const jitterMs = Math.floor(Math.random() * (50 * Math.pow(2, attempt)));
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
        continue;
      }
      if (!released) {
        released = true;
        client.release(broken);
      }
      throw err;
    } finally {
      if (!released) {
        released = true;
        client.release(broken);
      }
    }
  }
}

export async function withTenantTx<T>(tenantId: string, fn: (client: PoolClient) => Promise<T>, options?: { isolationLevel?: 'SERIALIZABLE' }): Promise<T> {
  return withSerializableRetry(fn, tenantId, options);
}
export async function withDbClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function closePgPool(): Promise<void> {
  const p = pool;
  pool = null;
  if (p) await p.end();
}