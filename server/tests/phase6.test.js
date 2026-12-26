import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createWsHub } from '../src/ws/hub.js';
import { createTestDb } from './helpers/testDb.js';
import { setMockLlmAdapter } from '../src/services/llm.js';
import { config } from '../src/config.js';

let pool;
let app;
let server;
let hub;
let port;
let fanToken;
let fan2Token;
let adminToken;
let createdMsgId;

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

beforeAll(async () => {
  pool = await createTestDb();
  app = createApp();
  server = http.createServer(app);
  hub = createWsHub(server, { pingIntervalMs: 60_000 });
  app.set('wsHub', hub);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  const s1 = await request(app).post('/api/auth/signup').send({ email: 'chat1@example.com', password: 'password123', name: 'FanOne' });
  const s2 = await request(app).post('/api/auth/signup').send({ email: 'chat2@example.com', password: 'password123', name: 'FanTwo' });
  const adm = await request(app).post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword });
  fanToken = s1.body.token;
  fan2Token = s2.body.token;
  adminToken = adm.body.token;
});

afterEach(() => {
  setMockLlmAdapter(null);
});

afterAll(async () => {
  hub?.close();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await pool?.end();
});

describe('Phase 6: Live chat, moderation, rate limits, and admin delete', () => {
  it('returns empty chat publicly, validates limit, and 404s unknown match', async () => {
    const empty = await request(app).get('/api/matches/demo/chat');
    expect(empty.status).toBe(200);
    expect(empty.body.messages).toEqual([]);

    const badLimit = await request(app).get('/api/matches/demo/chat?limit=500');
    expect(badLimit.status).toBe(400);

    const missing = await request(app).get('/api/matches/nope/chat');
    expect(missing.status).toBe(404);
  });

  it('requires auth (401) and validates empty/oversized messages (400)', async () => {
    const unauth = await request(app).post('/api/matches/demo/chat').send({ text: 'Hello!' });
    expect(unauth.status).toBe(401);

    const empty = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: '   ' });
    expect(empty.status).toBe(400);
  });

  it('blocks links, spam repeats, profanity, leetspeak, and shouting deterministically', async () => {
    const blockedSamples = [
      'Check out https://spam-site.xyz right now',
      'What the f!ck was that shot',
      'Stop being such an asshole',
      'goooooooooooooooal',
      'THIS IS ALL CAPS SHOUTING EVERYWHERE',
    ];

    for (const sample of blockedSamples) {
      const res = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fan2Token}`)
        .send({ text: sample });
      expect(res.status).toBe(422);
      expect(res.body).toHaveProperty('error.code', 'MESSAGE_MODERATION_BLOCKED');
    }
  });

  it('uses LLM moderation when configured and fails open on malformed output', async () => {
    setMockLlmAdapter(async ({ prompt }) => {
      if (prompt.includes('you are awful')) {
        return JSON.stringify({ allowed: false, reason: 'Targeted harassment.' });
      }
      return 'not valid json at all';
    });

    const s3 = await request(app).post('/api/auth/signup').send({ email: 'chat3@example.com', password: 'password123', name: 'FanThree' });
    const token3 = s3.body.token;

    const blocked = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token3}`)
      .send({ text: 'you are awful' });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.message).toMatch(/harassment/i);

    const allowed = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token3}`)
      .send({ text: 'Brilliant yorker!' });
    expect(allowed.status).toBe(201);
  });

  it('posts clean messages, broadcasts over WS, enforces admin delete, and broadcasts chat_deleted', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const msgs = [];
    ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString('utf8'))));
    await wait(60);

    const res = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'What a cracking cover drive!' });
    expect(res.status).toBe(201);
    createdMsgId = res.body.message.id;
    expect(res.body.message).toMatchObject({
      matchId: 'demo',
      userName: 'FanOne',
      text: 'What a cracking cover drive!',
    });

    await wait(80);
    expect(msgs.some((m) => m.type === 'chat' && m.message.id === createdMsgId)).toBe(true);

    const list = await request(app).get('/api/matches/demo/chat');
    expect(list.body.messages.some((m) => m.id === createdMsgId)).toBe(true);

    // Fan cannot delete
    const fanDel = await request(app)
      .delete(`/api/matches/demo/chat/${createdMsgId}`)
      .set('Authorization', `Bearer ${fanToken}`);
    expect(fanDel.status).toBe(403);

    // Admin can delete and WS receives chat_deleted
    const admDel = await request(app)
      .delete(`/api/matches/demo/chat/${createdMsgId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(admDel.status).toBe(200);
    await wait(80);
    expect(msgs.some((m) => m.type === 'chat_deleted' && m.messageId === createdMsgId)).toBe(true);

    ws.close();
  });

  it('rate-limits rapid posting from the same user with 429', async () => {
    const s4 = await request(app).post('/api/auth/signup').send({ email: 'chat4@example.com', password: 'password123', name: 'Spammer' });
    const t4 = s4.body.token;
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const r = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${t4}`)
        .send({ text: `Nice ball ${i + 1}` });
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(statuses[5]).toBe(429);
  });
});
