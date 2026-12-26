import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { config } from './config.js';
import { createApp } from './app.js';
import { setPool, closePool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';
import { startSimulator, stopSimulator } from './sim/simulator.js';
import { createWsHub } from './ws/hub.js';
import { registerCommentary } from './services/commentary.js';
import { registerInningsSummaries } from './services/summaries.js';

/**
 * Local zero-Docker runner using embedded real PostgreSQL (PGlite WASM).
 * Serializes checked-out clients with a simple mutex so concurrent REST/WS
 * transactions never interleave on the single PGlite connection.
 */
async function createEmbeddedPool() {
  const pg = new PGlite();
  let lockChain = Promise.resolve();

  const normalize = (res) => ({
    ...res,
    rowCount: res.rowCount ?? res.affectedRows ?? res.rows?.length ?? 0,
  });

  function acquireLock() {
    let releaseFn;
    const prev = lockChain;
    lockChain = new Promise((resolve) => {
      releaseFn = resolve;
    });
    return prev.then(() => releaseFn);
  }

  return {
    query: async (text, params) => {
      const unlock = await acquireLock();
      try {
        return normalize(await pg.query(text, params));
      } finally {
        unlock();
      }
    },
    connect: async () => {
      const unlock = await acquireLock();
      let released = false;
      return {
        query: async (text, params) => normalize(await pg.query(text, params)),
        exec: (sql) => pg.exec(sql),
        release: () => {
          if (!released) {
            released = true;
            unlock();
          }
        },
      };
    },
    end: async () => {
      await pg.close();
    },
  };
}

async function start() {
  if (!config.databaseUrl) {
    console.log('DATABASE_URL not set — starting embedded PostgreSQL (PGlite) for local preview...');
    const embeddedPool = await createEmbeddedPool();
    setPool(embeddedPool);
  }

  await runMigrations();
  await seedDatabase();

  const app = createApp();
  const server = http.createServer(app);
  const hub = createWsHub(server);
  app.set('wsHub', hub);

  const unregisterCommentary = registerCommentary(hub.broadcast);
  const unregisterSummaries = registerInningsSummaries(hub.broadcast);

  server.listen(config.port, '127.0.0.1', () => {
    console.log(`Krikbuzz Live server listening on http://localhost:${config.port}`);
    console.log(`WebSocket hub ready at ws://localhost:${config.port}/ws?matchId=demo&since=0`);
    console.log(`Demo admin login: ${config.adminEmail} / ${config.adminPassword}`);
    startSimulator('demo');
  });

  const shutdown = async () => {
    stopSimulator();
    unregisterCommentary();
    unregisterSummaries();
    hub.close();
    server.close();
    await closePool();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('Failed to start local server:', err);
  process.exit(1);
});
