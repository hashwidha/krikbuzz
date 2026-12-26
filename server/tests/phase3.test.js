import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createWsHub } from '../src/ws/hub.js';
import { createTestDb } from './helpers/testDb.js';
import { stepDelivery } from '../src/sim/simulator.js';

let pool;
let server;
let hub;
let port;

function connectWs(matchId, since = 0) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=${since}`);
    const received = [];
    ws.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')));
    });
    ws.on('open', () => resolve({ ws, received }));
    ws.on('error', reject);
  });
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

beforeAll(async () => {
  pool = await createTestDb();
  const app = createApp();
  server = http.createServer(app);
  hub = createWsHub(server, { pingIntervalMs: 60_000 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

afterAll(async () => {
  hub?.close();
  await new Promise((resolve) => server.close(resolve));
  await pool?.end();
});

describe('Phase 3: WebSocket hub and gapless replay', () => {
  it('fans out live balls in under 1 second with exact Section 6 payload shape', async () => {
    const clientA = await connectWs('demo', 0);
    const clientB = await connectWs('demo', 0);
    await wait(60);

    const t0 = Date.now();
    await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    await stepDelivery('demo', { outcome: '6', ignorePaused: true });
    await wait(120);

    expect(Date.now() - t0).toBeLessThan(1000);

    for (const c of [clientA, clientB]) {
      const seqs = c.received.filter((m) => m.type === 'ball').map((m) => m.seq);
      expect(seqs).toEqual([1, 2]);
      const first = c.received[0];
      expect(first).toMatchObject({
        type: 'ball',
        seq: 1,
        matchId: 'demo',
        game: 1,
        innings: 1,
        over: 1,
        ball: 1,
        isLegal: true,
        runsBat: 4,
        extraRuns: 0,
        extraType: null,
        wicket: null,
        commentary: null,
      });
      expect(first.score).toHaveProperty('overs', '0.1');
      expect(typeof first.batter).toBe('string');
      expect(typeof first.bowler).toBe('string');
      c.ws.close();
    }
  });

  it('replays every missed ball in exact ascending order with zero gaps or duplicates after disconnect', async () => {
    // Client saw up to seq=2, then disconnects while 10 balls are bowled (simulating 20s offline @ 2s/ball!)
    for (let i = 0; i < 10; i++) {
      await stepDelivery('demo', { outcome: i % 2 === 0 ? '1' : 'dot', ignorePaused: true });
    }

    const reconnecting = await connectWs('demo', 2);
    // Also bowl 2 more live balls immediately while replay may be in flight
    await stepDelivery('demo', { outcome: '2', ignorePaused: true });
    await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    await wait(200);

    const seqs = reconnecting.received.filter((m) => m.type === 'ball').map((m) => m.seq);
    // Must contain strictly 3..14 once each, in ascending order
    expect(seqs).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    reconnecting.ws.close();
  });

  it('delivers commentary, chat, leaderboard, and summary broadcast events', async () => {
    const c = await connectWs('demo', 14);
    await wait(60);

    hub.broadcast('demo', { type: 'commentary', ballSeq: 14, text: 'Cracking shot!' });
    hub.broadcast('demo', { type: 'chat', message: { id: 1, text: 'Go Mavericks!' } });
    hub.broadcast('demo', { type: 'leaderboard', leaderboard: [] });
    hub.broadcast('demo', { type: 'summary', innings: 1, highlights: ['a', 'b', 'c'] });
    await wait(80);

    expect(c.received.map((m) => m.type)).toEqual([
      'commentary',
      'chat',
      'leaderboard',
      'summary',
    ]);
    c.ws.close();
  });

  it('rejects unknown matchId with error message and closes socket', async () => {
    const c = await connectWs('does-not-exist', 0);
    await wait(100);
    expect(c.received[0]).toMatchObject({
      type: 'error',
      error: { code: 'MATCH_NOT_FOUND' },
    });
    c.ws.close();
  });
});
