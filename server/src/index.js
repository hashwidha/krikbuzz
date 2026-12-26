import http from 'node:http';
import { config, validateProductionEnv } from './config.js';
import { createApp } from './app.js';
import { runMigrations } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';
import { closePool } from './db/pool.js';
import { startSimulator, stopSimulator } from './sim/simulator.js';
import { createWsHub } from './ws/hub.js';
import { registerCommentary } from './services/commentary.js';
import { registerInningsSummaries } from './services/summaries.js';

async function start() {
  validateProductionEnv();
  await runMigrations();
  await seedDatabase();

  const app = createApp();
  const server = http.createServer(app);
  const hub = createWsHub(server, { redisUrl: config.redisUrl });
  app.set('wsHub', hub);
  if (config.redisUrl) {
    console.log(`[ws] Redis pub/sub scaling enabled (${config.redisUrl})`);
  }

  const unregisterCommentary = registerCommentary(hub.broadcast);
  const unregisterSummaries = registerInningsSummaries(hub.broadcast);

  server.listen(config.port, () => {
    console.log(`Krikbuzz Live server listening on http://localhost:${config.port}`);
    console.log(`WebSocket hub ready at ws://localhost:${config.port}/ws?matchId=demo&since=0`);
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
  console.error('Failed to start server:', err);
  process.exit(1);
});
