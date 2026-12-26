import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createTestDb } from './helpers/testDb.js';

let app;
let pool;
let fanToken;
let adminToken;

beforeAll(async () => {
  pool = await createTestDb();
  app = createApp();
});

afterAll(async () => {
  if (pool) await pool.end();
});

describe('Phase 1: Health, Migrations, Auth, and Roles', () => {
  it('GET /api/health returns { status: "ok" }', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('POST /api/auth/signup creates a fan user and ignores client-supplied role', async () => {
    const res = await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'fan1@example.com',
        password: 'password123',
        name: 'Fan One',
        role: 'admin',
      });

    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user).toMatchObject({
      email: 'fan1@example.com',
      name: 'Fan One',
      role: 'fan',
    });
    expect(res.body.user.password_hash).toBeUndefined();

    const decoded = jwt.verify(res.body.token, config.jwtSecret);
    expect(decoded.exp - decoded.iat).toBe(24 * 60 * 60);
    fanToken = res.body.token;
  });

  it('POST /api/auth/signup rejects duplicate email with 409 and structured error', async () => {
    const res = await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'FAN1@example.com',
        password: 'password123',
        name: 'Duplicate Fan',
      });

    expect(res.status).toBe(409);
    expect(res.body).toHaveProperty('error.code', 'DUPLICATE_EMAIL');
    expect(res.body).toHaveProperty('error.message');
  });

  it('POST /api/auth/signup rejects invalid input with 400 and structured error', async () => {
    const res = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'not-an-email', password: '12', name: '' });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error.code', 'VALIDATION_ERROR');
  });

  it('POST /api/auth/login rejects wrong password with 401', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'fan1@example.com', password: 'wrongpassword' });

    expect(res.status).toBe(401);
    expect(res.body).toHaveProperty('error.code', 'INVALID_CREDENTIALS');
  });

  it('POST /api/auth/login succeeds for fan and seeded admin', async () => {
    const fanRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'fan1@example.com', password: 'password123' });

    expect(fanRes.status).toBe(200);
    expect(fanRes.body.user.role).toBe('fan');

    const adminRes = await request(app)
      .post('/api/auth/login')
      .send({ email: config.adminEmail, password: config.adminPassword });

    expect(adminRes.status).toBe(200);
    expect(adminRes.body.user.role).toBe('admin');
    adminToken = adminRes.body.token;
  });

  it('POST /api/matches/demo/simulate returns 401 without token and 401 for bad token', async () => {
    const noTok = await request(app).post('/api/matches/demo/simulate').send({ action: 'step' });
    expect(noTok.status).toBe(401);
    expect(noTok.body).toHaveProperty('error.code', 'UNAUTHORIZED');

    const badTok = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', 'Bearer not-a-valid-jwt')
      .send({ action: 'step' });
    expect(badTok.status).toBe(401);
  });

  it('POST /api/matches/demo/simulate returns 403 for fan role', async () => {
    const res = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ action: 'step' });

    expect(res.status).toBe(403);
    expect(res.body).toHaveProperty('error.code', 'FORBIDDEN');
  });

  it('POST /api/matches/demo/simulate returns 200 { ok: true } for admin and 404 for unknown match', async () => {
    const okRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'step' });

    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ ok: true });

    const missingRes = await request(app)
      .post('/api/matches/unknown-match/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'step' });

    expect(missingRes.status).toBe(404);
    expect(missingRes.body).toHaveProperty('error.code', 'MATCH_NOT_FOUND');

    const badActionRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'explode' });

    expect(badActionRes.status).toBe(400);
  });

  it('GET /api/auth/me returns authenticated user', async () => {
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${fanToken}`);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('fan1@example.com');
  });
});
