import { PGlite } from '@electric-sql/pglite';
import { setPool } from '../../src/db/pool.js';
import { runMigrations } from '../../src/db/migrate.js';
import { seedDatabase } from '../../src/db/seed.js';

/**
 * Creates a fresh in-memory real PostgreSQL (PGlite WASM) instance wrapped in
 * a pg.Pool-compatible interface so Vitest suites exercise actual PostgreSQL SQL,
 * migrations, JSONB columns, constraints, and transactions without external Docker.
 */
export async function createTestDb() {
  const pg = new PGlite();

  const normalize = (res) => ({
    ...res,
    rowCount: res.rowCount ?? res.affectedRows ?? res.rows?.length ?? 0,
  });

  const clientWrapper = {
    query: async (text, params) => normalize(await pg.query(text, params)),
    exec: (sql) => pg.exec(sql),
    release: () => {},
  };

  const pool = {
    query: async (text, params) => normalize(await pg.query(text, params)),
    connect: async () => clientWrapper,
    end: async () => {
      await pg.close();
    },
  };

  setPool(pool);
  await runMigrations(pool);
  await seedDatabase(pool);
  return pool;
}
