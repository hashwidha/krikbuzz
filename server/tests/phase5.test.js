import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createWsHub } from '../src/ws/hub.js';
import { createTestDb } from './helpers/testDb.js';
import { stepDelivery } from '../src/sim/simulator.js';
import { computePredictionPoints } from '../src/services/predictions.js';

let pool;
let app;
let server;
let hub;
let port;
let fan1Token;
let fan2Token;
let fan3Token;

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

beforeAll(async () => {
  pool = await createTestDb();
  app = createApp();
  server = http.createServer(app);
  hub = createWsHub(server, { pingIntervalMs: 60_000 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  const s1 = await request(app).post('/api/auth/signup').send({ email: 'p1@example.com', password: 'password123', name: 'Alice' });
  const s2 = await request(app).post('/api/auth/signup').send({ email: 'p2@example.com', password: 'password123', name: 'Bob' });
  const s3 = await request(app).post('/api/auth/signup').send({ email: 'p3@example.com', password: 'password123', name: 'Carol' });
  fan1Token = s1.body.token;
  fan2Token = s2.body.token;
  fan3Token = s3.body.token;
});

afterAll(async () => {
  hub?.close();
  await new Promise((resolve) => server.close(resolve));
  await pool?.end();
});

describe('Phase 5: Predictions locking, scoring, and live leaderboard', () => {
  it('computes exact (10), adjacent (3), and non-adjacent (0) points', () => {
    expect(computePredictionPoints('0-5', 3)).toBe(10);
    expect(computePredictionPoints('6-10', 3)).toBe(3);
    expect(computePredictionPoints('11+', 3)).toBe(0);
    expect(computePredictionPoints('6-10', 10)).toBe(10);
    expect(computePredictionPoints('0-5', 6)).toBe(3);
    expect(computePredictionPoints('11+', 10)).toBe(3);
    expect(computePredictionPoints('11+', 15)).toBe(10);
  });

  it('requires auth (401) and validates bucket (400)', async () => {
    const unauth = await request(app)
      .post('/api/matches/demo/predictions')
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(unauth.status).toBe(401);

    const bad = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: '15+' });
    expect(bad.status).toBe(400);
  });

  it('accepts one prediction per fan per over and rejects duplicate with 409', async () => {
    const ok1 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(ok1.status).toBe(201);
    expect(ok1.body.prediction).toMatchObject({ innings: 1, over: 1, bucket: '6-10', points: null });

    const dup = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(dup.status).toBe(409);
    expect(dup.body).toHaveProperty('error.code', 'DUPLICATE_PREDICTION');

    const ok2 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(ok2.status).toBe(201);

    const ok3 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan3Token}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(ok3.status).toBe(201);
  });

  it('locks over 1 immediately on its first delivery even if it is an illegal wide', async () => {
    await stepDelivery('demo', { outcome: 'wide', ignorePaused: true }); // +1 extra run

    const late = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(late.status).toBe(409);
    expect(late.body).toHaveProperty('error.code', 'PREDICTION_LOCKED');
  });

  it('scores over 1 including extras, updates leaderboard, and broadcasts WS leaderboard event', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=1`);
    const wsMsgs = [];
    ws.on('message', (raw) => wsMsgs.push(JSON.parse(raw.toString('utf8'))));
    await wait(60);

    // Over 1 already has 1 extra (wide). Add 6 singles -> total 7 runs ("6-10")
    // Alice picked 6-10 -> 10 pts; Bob picked 0-5 -> 3 pts; Carol picked 11+ -> 3 pts
    for (let i = 0; i < 6; i++) {
      await stepDelivery('demo', { outcome: '1', ignorePaused: true });
    }
    await wait(120);

    const lbRes = await request(app).get('/api/matches/demo/leaderboard');
    expect(lbRes.status).toBe(200);
    expect(lbRes.body.leaderboard).toEqual([
      expect.objectContaining({ rank: 1, name: 'Alice', points: 10 }),
      expect.objectContaining({ rank: 2, name: 'Bob', points: 3 }),
      expect.objectContaining({ rank: 3, name: 'Carol', points: 3 }),
    ]);

    const lbWsEvent = wsMsgs.find((m) => m.type === 'leaderboard');
    expect(lbWsEvent).toBeTruthy();
    expect(lbWsEvent.leaderboard[0]).toMatchObject({ name: 'Alice', points: 10 });
    ws.close();
  });

  it('scores partial over when innings ends mid-over and keeps unstarted overs void', async () => {
    // Predict Over 2 (starts soon) and Over 5 (will never start!)
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 2, bucket: '0-5' });
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 5, bucket: '6-10' });

    // End innings 1 mid-over 2 with 4 runs then 10 wickets -> Over 2 total = 4 runs ("0-5" => +10 pts!)
    await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    for (let i = 0; i < 10; i++) {
      const m = (await request(app).get('/api/matches/demo')).body.match;
      if (m.innings === 2) break;
      await stepDelivery('demo', { outcome: 'wicket', ignorePaused: true });
    }

    const lbRes = await request(app).get('/api/matches/demo/leaderboard');
    const alice = lbRes.body.leaderboard.find((e) => e.name === 'Alice');
    expect(alice.points).toBe(20); // 10 (over 1) + 10 (over 2 partial)

    // Verify over 5 prediction remained NULL (void)
    const voidRes = await pool.query(
      'SELECT points FROM predictions WHERE match_id = $1 AND over_no = 5',
      ['demo']
    );
    expect(voidRes.rows[0].points).toBeNull();
  });
});
