import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createWsHub } from '../src/ws/hub.js';
import { createInMemoryBus, createRespParser, encodeRespCommand } from '../src/ws/redisBus.js';
import { createTestDb } from './helpers/testDb.js';
import { stepDelivery } from '../src/sim/simulator.js';
import { buildFallbackHighlights } from '../src/services/summaries.js';

let pool;
let app;
let serverA;
let serverB;
let hubA;
let hubB;
let portA;
let portB;
let fanToken;
let bus;

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function connectWs(port, matchId, since = 0) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=${since}`);
    const received = [];
    ws.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8'))));
    ws.on('open', () => resolve({ ws, received }));
    ws.on('error', reject);
  });
}

beforeAll(async () => {
  pool = await createTestDb();
  app = createApp();
  bus = createInMemoryBus();

  serverA = http.createServer(app);
  serverB = http.createServer(app);
  hubA = createWsHub(serverA, { pingIntervalMs: 60_000, bus, instanceId: 'inst-a' });
  hubB = createWsHub(serverB, { pingIntervalMs: 60_000, bus, instanceId: 'inst-b' });

  await new Promise((resolve) => serverA.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  portA = serverA.address().port;
  portB = serverB.address().port;

  const s = await request(app)
    .post('/api/auth/signup')
    .send({ email: 'p9@example.com', password: 'password123', name: 'ScaleTester' });
  fanToken = s.body.token;
});

afterAll(async () => {
  hubA?.close();
  hubB?.close();
  bus?.close();
  if (serverA?.listening) await new Promise((resolve) => serverA.close(resolve));
  if (serverB?.listening) await new Promise((resolve) => serverB.close(resolve));
  await pool?.end();
});

describe('G1, M6(b), G2, and 50-client WS fan-out verification', () => {
  it('delivers every live ball to 50 simultaneous WebSocket clients within 1 second', async () => {
    const clients = await Promise.all(
      Array.from({ length: 50 }, () => connectWs(portA, 'demo', 0))
    );
    await wait(80);

    const t0 = Date.now();
    await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    await stepDelivery('demo', { outcome: '1', ignorePaused: true });

    // Poll up to 1s for all 50 clients to receive seq 1 and 2
    let allSynced = false;
    while (Date.now() - t0 < 1000) {
      allSynced = clients.every((c) => {
        const seqs = c.received.filter((m) => m.type === 'ball').map((m) => m.seq);
        return seqs.length === 2 && seqs[0] === 1 && seqs[1] === 2;
      });
      if (allSynced) break;
      await wait(15);
    }

    const elapsed = Date.now() - t0;
    expect(allSynced).toBe(true);
    expect(elapsed).toBeLessThan(1000);

    for (const c of clients) c.ws.close();
  });

  it('G1: fans out chat, commentary, and summary across two WS hub instances with no echo duplicates', async () => {
    const clientOnA = await connectWs(portA, 'demo', 2);
    const clientOnB = await connectWs(portB, 'demo', 2);
    await wait(60);

    hubA.broadcast('demo', { type: 'chat', message: { id: 99, text: 'Hello across Redis!' } });
    hubA.broadcast('demo', { type: 'commentary', ballSeq: 2, text: 'Crisp single!' });
    await wait(25);
    hubB.broadcast('demo', { type: 'summary', innings: 1, highlights: ['h1', 'h2', 'h3'] });
    await wait(80);

    const typesA = clientOnA.received.map((m) => m.type);
    const typesB = clientOnB.received.map((m) => m.type);
    expect(typesA).toEqual(['chat', 'commentary', 'summary']);
    expect(typesB).toEqual(['chat', 'commentary', 'summary']);

    clientOnA.ws.close();
    clientOnB.ws.close();
  });

  it('encodes and incrementally parses RESP2 Redis pub/sub frames across split chunks', () => {
    const cmd = encodeRespCommand(['PUBLISH', 'krikbuzz:match:events', '{"ok":true}']);
    expect(cmd.toString('utf8')).toBe('*3\r\n$7\r\nPUBLISH\r\n$21\r\nkrikbuzz:match:events\r\n$11\r\n{"ok":true}\r\n');

    const frames = [];
    const push = createRespParser((f) => frames.push(f));
    const raw = Buffer.from('*3\r\n$7\r\nmessage\r\n$21\r\nkrikbuzz:match:events\r\n$11\r\n{"ok":true}\r\n');
    // Split mid-frame to ensure streaming safety
    push(raw.subarray(0, 12));
    push(raw.subarray(12, 35));
    push(raw.subarray(35));

    expect(frames).toEqual([['message', 'krikbuzz:match:events', '{"ok":true}']]);
  });

  it('M6(b): refuses questions the stored match data cannot answer', async () => {
    const unanswerable = [
      'What is the weather in Mumbai right now?',
      'Who is the third umpire?',
      'Who won the toss today?',
      'What did the coach say in the press conference?',
    ];

    for (const q of unanswerable) {
      const res = await request(app)
        .post('/api/matches/demo/ask')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ question: q });
      expect(res.status).toBe(200);
      expect(res.body.answer).toMatch(/can't answer/i);
    }
  });

  it('G2: produces exactly 3 concise factual highlights in fallback innings summaries', () => {
    const highlights = buildFallbackHighlights(
      { battingTeam: 'Mumbai Mavericks', bowlingTeam: 'Delhi Dynamos' },
      {
        runs: 152,
        wickets: 6,
        overs: '20.0',
        runRate: 7.6,
        fours: 14,
        sixes: 5,
        extras: 7,
        topBatter: { name: 'Rohan Kulkarni', runs: 62, balls: 41, fours: 6, sixes: 3 },
        topBowler: { name: 'Aditya Sethi', wickets: 3, runs: 28, legalBalls: 24 },
      }
    );
    expect(highlights).toHaveLength(3);
  });
});
