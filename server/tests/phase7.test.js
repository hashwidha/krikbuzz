import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createWsHub } from '../src/ws/hub.js';
import { createTestDb } from './helpers/testDb.js';
import { stepDelivery } from '../src/sim/simulator.js';
import { setMockLlmAdapter } from '../src/services/llm.js';
import { registerCommentary, buildFallbackCommentary } from '../src/services/commentary.js';
import { registerInningsSummaries } from '../src/services/summaries.js';

let pool;
let app;
let server;
let hub;
let port;
let fanToken;
let unregCommentary;
let unregSummaries;

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

beforeAll(async () => {
  pool = await createTestDb();
  app = createApp();
  server = http.createServer(app);
  hub = createWsHub(server, { pingIntervalMs: 60_000 });
  app.set('wsHub', hub);
  unregCommentary = registerCommentary(hub.broadcast);
  unregSummaries = registerInningsSummaries(hub.broadcast);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  const s = await request(app)
    .post('/api/auth/signup')
    .send({ email: 'ask@example.com', password: 'password123', name: 'CuriousFan' });
  fanToken = s.body.token;
});

afterEach(() => {
  setMockLlmAdapter(null);
});

afterAll(async () => {
  unregCommentary?.();
  unregSummaries?.();
  hub?.close();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await pool?.end();
});

describe('Phase 7: Commentary, Innings Summaries, Ask the Match, and My Predictions', () => {
  it('generates fallback commentary, persists to DB, and broadcasts WS commentary event', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const msgs = [];
    ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString('utf8'))));
    await wait(60);

    await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    await stepDelivery('demo', { outcome: '6', ignorePaused: true });
    await stepDelivery('demo', { outcome: 'wide', ignorePaused: true });
    await wait(250);

    const commentaryEvents = msgs.filter((m) => m.type === 'commentary');
    expect(commentaryEvents.length).toBeGreaterThanOrEqual(3);
    expect(commentaryEvents.find((c) => c.ballSeq === 1)?.text).toMatch(/four|4/i);
    expect(commentaryEvents.find((c) => c.ballSeq === 2)?.text).toMatch(/six|6/i);

    const ballsRes = await request(app).get('/api/matches/demo/balls?since=0');
    expect(ballsRes.body.balls[0].commentary).toBeTruthy();
    expect(ballsRes.body.balls[1].commentary).toBeTruthy();

    ws.close();
  });

  it('builds deterministic fallback commentary for wicket and dot deliveries', () => {
    const w = buildFallbackCommentary({
      seq: 9,
      over: 2,
      ball: 1,
      batter: 'Arjun',
      bowler: 'Varun',
      runsBat: 0,
      extraRuns: 0,
      extraType: null,
      wicket: 'caught',
      score: { runs: 11, wickets: 1, overs: '1.1' },
    });
    expect(w).toMatch(/Arjun/);
    expect(w).toMatch(/Varun/);
    expect(w).toMatch(/caught/i);
  });

  it('requires auth for Ask (401), validates input (400), and answers from live match data', async () => {
    const unauth = await request(app).post('/api/matches/demo/ask').send({ question: 'score?' });
    expect(unauth.status).toBe(401);

    const bad = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: 'a' });
    expect(bad.status).toBe(400);

    const scoreAns = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: "What's the current score?" });
    expect(scoreAns.status).toBe(200);
    expect(scoreAns.body.grounded).toBe(true);
    expect(scoreAns.body.source).toBe('match-data');
    expect(scoreAns.body.answer).toMatch(/11\/0/); // 4 + 6 + 1 wide

    const bndryAns = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: 'How many fours and sixes?' });
    expect(bndryAns.status).toBe(200);
    expect(bndryAns.body.answer).toMatch(/1 four and 1 six/i);

    const extrasAns = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: 'Any extras so far?' });
    expect(extrasAns.status).toBe(200);
    expect(extrasAns.body.answer).toMatch(/1 wide\b/i);
  });

  it('uses LLM adapter when configured for Ask and marks source as llm', async () => {
    setMockLlmAdapter(async ({ prompt }) => {
      expect(prompt).toContain('Mumbai Mavericks');
      return 'Mumbai Mavericks are 11/0 with 1 four and 1 six.';
    });

    const res = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: 'Summarize the match so far' });
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('llm');
    expect(res.body.answer).toContain('11/0');
  });

  it('returns the signed-in user predictions via GET /api/matches/:id/predictions/me', async () => {
    const createRes = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 2, bucket: '6-10' });
    expect(createRes.status).toBe(201);

    const unauth = await request(app).get('/api/matches/demo/predictions/me');
    expect(unauth.status).toBe(401);

    const mine = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('Authorization', `Bearer ${fanToken}`);
    expect(mine.status).toBe(200);
    expect(mine.body.predictions).toHaveLength(1);
    expect(mine.body.predictions[0]).toMatchObject({ innings: 1, over: 2, bucket: '6-10' });
  });

  it('persists innings summary and broadcasts WS summary when innings 1 ends', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=3`);
    const msgs = [];
    ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString('utf8'))));
    await wait(60);

    for (let i = 0; i < 10; i++) {
      await stepDelivery('demo', { outcome: 'wicket', ignorePaused: true });
    }
    await wait(350);

    const summaryEvent = msgs.find((m) => m.type === 'summary');
    expect(summaryEvent).toBeTruthy();
    expect(summaryEvent.innings).toBe(1);
    expect(summaryEvent.highlights.length).toBeGreaterThanOrEqual(3);

    const sumRes = await request(app).get('/api/matches/demo/summaries');
    expect(sumRes.status).toBe(200);
    expect(sumRes.body.summaries).toHaveLength(1);
    expect(sumRes.body.summaries[0].highlights[0]).toMatch(/11\/10/);

    ws.close();
  });
});
