import http from 'node:http';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import WebSocket from 'ws';
import { createTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { createWsHub } from '../src/ws/hub.js';
import { stepDelivery } from '../src/sim/simulator.js';

let db;
let server;
let hub;
let wsBase;

function connectClient(matchId, since = 0) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}?matchId=${matchId}&since=${since}`);
    const received = [];
    const seenSeqs = new Set();
    let duplicates = 0;

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') {
        if (seenSeqs.has(msg.seq)) {
          duplicates += 1;
        }
        seenSeqs.add(msg.seq);
        received.push({ seq: msg.seq, receivedAt: performance.now() });
      }
    });

    ws.on('open', () =>
      resolve({
        ws,
        received,
        get duplicates() {
          return duplicates;
        },
        close: () =>
          new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once('close', res);
            ws.close();
          }),
      })
    );
    ws.on('error', reject);
  });
}

function waitForCount(client, expectedCount, timeoutMs = 4000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (client.received.length >= expectedCount) return resolve();
      if (Date.now() - start > timeoutMs) {
        return reject(
          new Error(`Timed out waiting for ${expectedCount} balls (got ${client.received.length})`)
        );
      }
      setTimeout(check, 15);
    };
    check();
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

describe('Phase 3 Realtime Load Test (50 Clients + Reconnection Replay)', () => {
  beforeEach(async () => {
    db = await createTestDb();
    const app = createApp();
    server = http.createServer(app);
    hub = createWsHub(server);
    app.set('wsHub', hub);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    wsBase = `ws://127.0.0.1:${port}/ws`;
  });

  afterEach(async () => {
    hub?.close();
    await new Promise((resolve) => server?.close(resolve));
    await db?.end();
  });

  it('delivers 20 events across 50 clients under 1s with 0 loss, 0 duplicates, and gapless replay', async () => {
    const CLIENT_COUNT = 50;
    const PHASE1_EVENTS = 15;
    const PHASE2_EVENTS = 5;
    const DISCONNECT_COUNT = 10;

    const clients = await Promise.all(
      Array.from({ length: CLIENT_COUNT }, () => connectClient('demo', 0))
    );
    expect(hub.connectionCount('demo')).toBe(CLIENT_COUNT);

    const publishTimes = new Map();
    for (let i = 1; i <= PHASE1_EVENTS; i++) {
      publishTimes.set(i, performance.now());
      await stepDelivery('demo', { outcome: '1', ignorePaused: true });
    }

    await Promise.all(clients.map((c) => waitForCount(c, PHASE1_EVENTS)));

    // Disconnect 10 selected clients, publish 5 more events, then reconnect them with since=15
    const disconnected = clients.slice(0, DISCONNECT_COUNT);
    const stayedConnected = clients.slice(DISCONNECT_COUNT);
    await Promise.all(disconnected.map((c) => c.close()));

    for (let i = PHASE1_EVENTS + 1; i <= PHASE1_EVENTS + PHASE2_EVENTS; i++) {
      publishTimes.set(i, performance.now());
      await stepDelivery('demo', { outcome: '4', ignorePaused: true });
    }

    await Promise.all(stayedConnected.map((c) => waitForCount(c, PHASE1_EVENTS + PHASE2_EVENTS)));

    const reconnected = await Promise.all(
      Array.from({ length: DISCONNECT_COUNT }, () => connectClient('demo', PHASE1_EVENTS))
    );
    await Promise.all(reconnected.map((c) => waitForCount(c, PHASE2_EVENTS)));

    // Compute latency, ordering, loss, and duplicate metrics
    const latencies = [];
    let missingEvents = 0;
    let duplicateEvents = 0;
    let outOfOrder = 0;

    for (const c of stayedConnected) {
      duplicateEvents += c.duplicates;
      if (c.received.length < PHASE1_EVENTS + PHASE2_EVENTS) {
        missingEvents += PHASE1_EVENTS + PHASE2_EVENTS - c.received.length;
      }
      for (let i = 0; i < c.received.length; i++) {
        const evt = c.received[i];
        if (i > 0 && evt.seq <= c.received[i - 1].seq) outOfOrder += 1;
        latencies.push(Math.max(0, evt.receivedAt - publishTimes.get(evt.seq)));
      }
    }

    let replayMissing = 0;
    let replayDuplicates = 0;
    for (const c of reconnected) {
      replayDuplicates += c.duplicates;
      const seqs = c.received.map((r) => r.seq);
      const expected = [16, 17, 18, 19, 20];
      for (const s of expected) {
        if (!seqs.includes(s)) replayMissing += 1;
      }
    }

    latencies.sort((a, b) => a - b);
    const avgLatencyMs = latencies.reduce((a, b) => a + b, 0) / latencies.length;
    const p95LatencyMs = percentile(latencies, 95);
    const maxLatencyMs = latencies[latencies.length - 1] || 0;
    const totalExpected = stayedConnected.length * (PHASE1_EVENTS + PHASE2_EVENTS);
    const deliverySuccessRate = ((totalExpected - missingEvents) / totalExpected) * 100;

    console.info(
      JSON.stringify(
        {
          report: 'Phase 3 WebSocket Load Test',
          clients: CLIENT_COUNT,
          events: PHASE1_EVENTS + PHASE2_EVENTS,
          avgLatencyMs: Number(avgLatencyMs.toFixed(2)),
          p95LatencyMs: Number(p95LatencyMs.toFixed(2)),
          maxLatencyMs: Number(maxLatencyMs.toFixed(2)),
          deliverySuccessRate: `${deliverySuccessRate.toFixed(2)}%`,
          missingEvents,
          duplicateEvents,
          outOfOrder,
          reconnectedClients: DISCONNECT_COUNT,
          replayMissing,
          replayDuplicates,
        },
        null,
        2
      )
    );

    expect(maxLatencyMs).toBeLessThan(1000);
    expect(missingEvents).toBe(0);
    expect(duplicateEvents).toBe(0);
    expect(outOfOrder).toBe(0);
    expect(replayMissing).toBe(0);
    expect(replayDuplicates).toBe(0);

    await Promise.all([...stayedConnected, ...reconnected].map((c) => c.close()));
  });
});
