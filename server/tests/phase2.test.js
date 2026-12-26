import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createTestDb } from './helpers/testDb.js';
import {
  calcRunRate,
  computeScoreFromBalls,
  formatOvers,
  isBowlerCreditedWicket,
  OUTCOME_WEIGHTS,
  bucketForRuns,
} from '../src/services/scoring.js';
import { stepDelivery } from '../src/sim/simulator.js';

let app;
let pool;
let adminToken;

beforeAll(async () => {
  pool = await createTestDb();
  app = createApp();
  const loginRes = await request(app)
    .post('/api/auth/login')
    .send({ email: config.adminEmail, password: config.adminPassword });
  adminToken = loginRes.body.token;
});

afterAll(async () => {
  if (pool) await pool.end();
});

describe('Phase 2: Scoring rules (unit)', () => {
  it('sums outcome weights to 100%', () => {
    const sum = OUTCOME_WEIGHTS.reduce((a, b) => a + b.weight, 0);
    expect(sum).toBe(100);
  });

  it('formats overs from legal balls only and handles zero-ball run rate', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(39)).toBe('6.3');
    expect(calcRunRate(0, 0)).toBe(0);
    expect(calcRunRate(61, 39)).toBe(9.38);
  });

  it('does not credit run-outs to the bowler', () => {
    expect(isBowlerCreditedWicket('run_out')).toBe(false);
    expect(isBowlerCreditedWicket('bowled')).toBe(true);
    expect(isBowlerCreditedWicket('caught')).toBe(true);
    expect(isBowlerCreditedWicket('lbw')).toBe(true);
    expect(isBowlerCreditedWicket('stumped')).toBe(true);
    expect(isBowlerCreditedWicket(null)).toBe(false);
  });

  it('maps over runs to exact buckets', () => {
    expect(bucketForRuns(0)).toBe('0-5');
    expect(bucketForRuns(5)).toBe('0-5');
    expect(bucketForRuns(6)).toBe('6-10');
    expect(bucketForRuns(10)).toBe('6-10');
    expect(bucketForRuns(11)).toBe('11+');
  });
});

describe('Phase 2: Simulator, match APIs, and ball APIs', () => {
  it('seeds demo match with 2 fictional teams of 11 and >= 5 bowlers each', async () => {
    const res = await pool.query(
      'SELECT team, is_bowler FROM players WHERE match_id = $1',
      ['demo']
    );
    expect(res.rows.length).toBe(22);

    const byTeam = {};
    for (const r of res.rows) {
      byTeam[r.team] = byTeam[r.team] || { count: 0, bowlers: 0 };
      byTeam[r.team].count += 1;
      if (r.is_bowler) byTeam[r.team].bowlers += 1;
    }
    const teams = Object.values(byTeam);
    expect(teams.length).toBe(2);
    for (const t of teams) {
      expect(t.count).toBe(11);
      expect(t.bowlers).toBeGreaterThanOrEqual(5);
    }
  });

  it('GET /api/matches returns exact contract shape with openPrediction { innings: 1, over: 1 }', async () => {
    const res = await request(app).get('/api/matches');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.matches)).toBe(true);
    const demo = res.body.matches.find((m) => m.id === 'demo');
    expect(demo).toMatchObject({
      id: 'demo',
      teams: { a: 'Mumbai Mavericks', b: 'Delhi Dynamos' },
      status: 'live',
      lastSeq: 0,
      score: { runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: 0 },
      openPrediction: { innings: 1, over: 1 },
    });
  });

  it('locks openPrediction immediately on the first ball even if it is an illegal wide', async () => {
    await stepDelivery('demo', { outcome: 'wide', ignorePaused: true });
    const matchRes = await request(app).get('/api/matches/demo');
    expect(matchRes.status).toBe(200);
    expect(matchRes.body.match.lastSeq).toBe(1);
    expect(matchRes.body.match.score).toEqual({
      runs: 1,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      runRate: 0,
    });
    expect(matchRes.body.match.openPrediction).toEqual({ innings: 1, over: 2 });
  });

  it('rotates strike on odd runs and end of over, and totals match stored balls exactly', async () => {
    const beforeMatch = (await request(app).get('/api/matches/demo')).body.match;
    const opener1 = beforeMatch.batters[0].id;
    const opener2 = beforeMatch.batters[1].id;

    // Ball 1 (legal): 1 run -> strike rotates
    await stepDelivery('demo', { outcome: '1', ignorePaused: true });
    const afterSingle = (await request(app).get('/api/matches/demo')).body.match;
    expect(afterSingle.batters[0].id).toBe(opener2);
    expect(afterSingle.batters[1].id).toBe(opener1);

    // Ball 2 (illegal): noball -> adds 1 extra run, legalBalls stays 1
    await stepDelivery('demo', { outcome: 'noball', ignorePaused: true });
    const afterNb = (await request(app).get('/api/matches/demo')).body.match;
    expect(afterNb.score.legalBalls).toBe(1);
    expect(afterNb.score.runs).toBe(3); // wide(1) + 1 + nb(1)

    // Complete over 1 (5 more legal balls: 4, 6, dot, 2, dot)
    await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    await stepDelivery('demo', { outcome: '6', ignorePaused: true });
    await stepDelivery('demo', { outcome: 'dot', ignorePaused: true });
    await stepDelivery('demo', { outcome: '2', ignorePaused: true });
    await stepDelivery('demo', { outcome: 'dot', ignorePaused: true });

    const endOver1 = (await request(app).get('/api/matches/demo')).body.match;
    expect(endOver1.score.legalBalls).toBe(6);
    expect(endOver1.score.overs).toBe('1.0');

    // End of over rotated strike back to opener1
    expect(endOver1.batters[0].id).toBe(opener1);

    // Verify sum of stored balls equals scoreboard exactly
    const ballsRes = await request(app).get('/api/matches/demo/balls?since=0');
    expect(ballsRes.status).toBe(200);
    const recomputed = computeScoreFromBalls(ballsRes.body.balls);
    expect(endOver1.score).toEqual(recomputed);

    // Verify `since` filter returns strictly seq > since ascending
    const sinceRes = await request(app).get('/api/matches/demo/balls?since=4');
    expect(sinceRes.status).toBe(200);
    expect(sinceRes.body.balls.map((b) => b.seq)).toEqual([5, 6, 7, 8]);
    for (const b of sinceRes.body.balls) {
      expect(b).toHaveProperty('type', 'ball');
      expect(b).toHaveProperty('runsBat');
      expect(b).toHaveProperty('extraRuns');
      expect(b).toHaveProperty('isLegal');
      expect(b).toHaveProperty('score');
    }

    // Invalid `since` returns 400; unknown match returns 404
    expect((await request(app).get('/api/matches/demo/balls?since=-1')).status).toBe(400);
    expect((await request(app).get('/api/matches/nope/balls')).status).toBe(404);
  });

  it('never assigns the same bowler to consecutive overs', async () => {
    const over1Ball = (await request(app).get('/api/matches/demo/balls?since=0')).body.balls[0];
    await stepDelivery('demo', { outcome: 'dot', ignorePaused: true });
    const ballsNow = (await request(app).get('/api/matches/demo/balls?since=0')).body.balls;
    const over2Ball = ballsNow.find((b) => b.over === 2);
    expect(over2Ball).toBeTruthy();
    expect(over2Ball.bowler).not.toBe(over1Ball.bowler);
  });

  it('supports simulate actions pause, resume, step, and reset (preserving seq)', async () => {
    const before = (await request(app).get('/api/matches/demo')).body.match;

    const pauseRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'pause' });
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body).toEqual({ ok: true });

    // Background tick (ignorePaused=false) should skip when paused
    const skipped = await stepDelivery('demo', { outcome: '4' });
    expect(skipped.skipped).toBe(true);

    // Explicit step action still advances
    const stepRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'step' });
    expect(stepRes.status).toBe(200);
    expect(stepRes.body).toEqual({ ok: true });

    const afterStep = (await request(app).get('/api/matches/demo')).body.match;
    expect(afterStep.lastSeq).toBe(before.lastSeq + 1);

    const resumeRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'resume' });
    expect(resumeRes.status).toBe(200);

    // Reset increments `game` while NEVER resetting `lastSeq`
    const resetRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'reset' });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body).toEqual({ ok: true });

    const afterReset = (await request(app).get('/api/matches/demo')).body.match;
    expect(afterReset.game).toBe(afterStep.game + 1);
    expect(afterReset.innings).toBe(1);
    expect(afterReset.lastSeq).toBe(afterStep.lastSeq);
    expect(afterReset.score.runs).toBe(0);
    expect(afterReset.openPrediction).toEqual({ innings: 1, over: 1 });
  });

  it('transitions innings 1 -> 2 on 10 wickets, completes game 2, and loops to next game preserving seq', async () => {
    const startMatch = (await request(app).get('/api/matches/demo')).body.match;
    const startGame = startMatch.game;
    const startSeq = startMatch.lastSeq;

    // Bowl 10 wickets to end innings 1
    for (let i = 0; i < 10; i++) {
      await stepDelivery('demo', { outcome: 'wicket', ignorePaused: true });
    }
    const inn2 = (await request(app).get('/api/matches/demo')).body.match;
    expect(inn2.innings).toBe(2);
    expect(inn2.target).toBe(1);
    expect(inn2.score.runs).toBe(0);
    expect(inn2.openPrediction).toEqual({ innings: 2, over: 1 });

    // Chase target of 1 with a single -> match completed
    await stepDelivery('demo', { outcome: '1', ignorePaused: true });
    const done = (await request(app).get('/api/matches/demo')).body.match;
    expect(done.status).toBe('completed');
    expect(done.result).toMatch(/won by 10 wickets/i);

    // Next delivery loops into a new game while seq continues monotonically
    await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    const looped = (await request(app).get('/api/matches/demo')).body.match;
    expect(looped.game).toBe(startGame + 1);
    expect(looped.status).toBe('live');
    expect(looped.innings).toBe(1);
    expect(looped.lastSeq).toBe(startSeq + 12);
    expect(looped.score.runs).toBe(4);
  });
});
