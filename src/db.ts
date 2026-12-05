import { Pool, type QueryResultRow } from 'pg';
import { env } from './config.js';

const databaseHost = new URL(env.DATABASE_URL).hostname;
const isLocalDatabase = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(databaseHost);
const useSsl = env.DATABASE_SSL === 'true' || (env.DATABASE_SSL !== 'false' && !isLocalDatabase);

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  keepAlive: true, // stops the host/DB from silently dropping idle sockets, which made the first request after idle slow
  idleTimeoutMillis: 60_000,
  connectionTimeoutMillis: 10_000, // fail fast instead of hanging the login request
  ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
});

export function query<T extends QueryResultRow>(text: string, values: unknown[] = []) {
  return pool.query<T>(text, values);
}

// An idle client dropped by the database must not crash the process; the pool opens a new one.
pool.on('error', (error) => console.error('Idle PostgreSQL client error:', error.message));