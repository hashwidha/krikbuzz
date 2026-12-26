import pg from 'pg';
import { config } from '../config.js';

const { Pool } = pg;

let activePool = null;

/**
 * Returns a pg-compatible pool interface:
 *   query(text, params) -> { rows, rowCount }
 *   connect()           -> { query, release }
 *   end()               -> Promise<void>
 */
export function getPool() {
  if (!activePool) {
    if (!config.databaseUrl) {
      throw new Error(
        'DATABASE_URL is not set. Start PostgreSQL (e.g. docker compose up postgres) and set DATABASE_URL in .env.'
      );
    }
    activePool = new Pool({
      connectionString: config.databaseUrl,
      max: 20,
    });
  }
  return activePool;
}

/**
 * Allows Vitest tests (or embedded PostgreSQL mode) to inject a real PGlite-backed
 * pg-compatible pool implementing identical PostgreSQL SQL semantics.
 */
export function setPool(customPool) {
  activePool = customPool;
}

export async function closePool() {
  if (activePool) {
    await activePool.end();
    activePool = null;
  }
}

export async function query(text, params) {
  return getPool().query(text, params);
}

/**
 * Runs a callback inside a single PostgreSQL transaction (BEGIN / COMMIT / ROLLBACK).
 */
export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
