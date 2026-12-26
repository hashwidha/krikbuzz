import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import { serializeBallRow } from '../services/scoring.js';
import { onBallCommitted } from '../sim/simulator.js';
import { getLeaderboard } from '../services/predictions.js';
import { createRedisBus } from './redisBus.js';

const PING_INTERVAL_MS = 30_000;
const MAX_WS_BUFFERED_BYTES = 1_024 * 1_024; // 1 MB backpressure guard for slow clients

/**
 * WebSocket Hub mounted at /ws?matchId=<id>&since=<seq>.
 * Reading requires no token (assumption).
 *
 * Gapless Replay Protocol (Section 6):
 * 1. Register socket with a buffer so live messages arriving during DB query are held.
 * 2. Query balls with `seq > since` ordered ASC and send them in sequence order.
 * 3. Flush buffered balls with `seq > lastSentSeq` (sorted ASC), then non-ball events.
 * 4. Switch socket to direct live mode, ignoring duplicates / out-of-order seqs.
 *
 * G1 Horizontal Scaling:
 * Pass `redisUrl` or a custom `bus` (`{ publish, subscribe, close }`) to fan out
 * events across multiple server instances with origin deduplication.
 */
export function createWsHub(
  server,
  { pingIntervalMs = PING_INTERVAL_MS, bus = null, redisUrl = '', instanceId = crypto.randomUUID() } = {}
) {
  const wss = new WebSocketServer({ noServer: true });
  // Map<matchId, Set<ClientEntry>>
  const rooms = new Map();
  const activeBus = bus || (redisUrl ? createRedisBus(redisUrl) : null);
  const ownsBus = !bus && Boolean(activeBus);

  function getRoom(matchId) {
    if (!rooms.has(matchId)) rooms.set(matchId, new Set());
    return rooms.get(matchId);
  }

  function removeClient(client) {
    const room = rooms.get(client.matchId);
    if (!room) return;
    room.delete(client);
    if (room.size === 0) rooms.delete(client.matchId);
  }

  function sendJson(clientOrWs, payload) {
    const ws = clientOrWs?.ws ? clientOrWs.ws : clientOrWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      ws.terminate();
      if (clientOrWs?.ws) removeClient(clientOrWs);
      return;
    }
    try {
      ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
    } catch {
      ws.terminate();
      if (clientOrWs?.ws) removeClient(clientOrWs);
    }
  }

  function deliverLive(client, msg) {
    if (msg.type === 'ball') {
      if (msg.seq <= client.lastSentSeq) return;
      client.lastSentSeq = msg.seq;
    }
    sendJson(client, msg);
  }

  function broadcastLocal(matchId, msg) {
    const room = rooms.get(matchId);
    if (!room || room.size === 0) return;

    for (const client of room) {
      if (client.replaying) {
        client.buffer.push(msg);
      } else {
        deliverLive(client, msg);
      }
    }
  }

  function broadcast(matchId, msg) {
    broadcastLocal(matchId, msg);
    if (activeBus) {
      activeBus.publish(matchId, msg, instanceId);
    }
  }

  const unsubscribeBus = activeBus
    ? activeBus.subscribe((matchId, msg, originId) => {
        if (originId === instanceId) return;
        broadcastLocal(matchId, msg);
      })
    : () => {};

  async function replayClient(client, sinceSeq) {
    const startSince = Number.isInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
    client.replaying = true;
    client.lastSentSeq = startSince;
    client.buffer = [];

    try {
      const res = await query(
        `SELECT b.*,
                bp.name AS batter_name,
                bwp.name AS bowler_name
         FROM balls b
         LEFT JOIN players bp ON bp.id = b.batter_id
         LEFT JOIN players bwp ON bwp.id = b.bowler_id
         WHERE b.match_id = $1 AND b.seq > $2
         ORDER BY b.seq ASC`,
        [client.matchId, startSince]
      );

      if (client.ws.readyState !== WebSocket.OPEN) return;

      for (const row of res.rows) {
        const ballMsg = serializeBallRow(row);
        if (ballMsg.seq > client.lastSentSeq) {
          sendJson(client.ws, ballMsg);
          client.lastSentSeq = ballMsg.seq;
        }
      }

      // Flush buffered events arrived during async DB query
      const bufferedBalls = [];
      const bufferedOthers = [];
      for (const evt of client.buffer) {
        if (evt.type === 'ball') bufferedBalls.push(evt);
        else bufferedOthers.push(evt);
      }
      client.buffer = [];

      bufferedBalls.sort((a, b) => a.seq - b.seq);
      for (const b of bufferedBalls) {
        if (b.seq > client.lastSentSeq) {
          sendJson(client.ws, b);
          client.lastSentSeq = b.seq;
        }
      }
      for (const other of bufferedOthers) {
        sendJson(client.ws, other);
      }
    } catch (err) {
      console.error('[ws] Replay failed:', err.message);
      sendJson(client.ws, {
        type: 'error',
        error: { code: 'REPLAY_FAILED', message: 'Failed to replay missed balls.' },
      });
    } finally {
      client.replaying = false;
    }
  }

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, url);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', async (ws, req, url) => {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceParam = url.searchParams.get('since');
    const parsedSince = sinceParam !== null ? Number(sinceParam) : 0;
    const since = Number.isInteger(parsedSince) && parsedSince >= 0 ? parsedSince : 0;

    // Optional token verification: public read-only connections remain allowed,
    // but if a token is supplied it must be a valid JWT.
    let wsUser = null;
    const tokenParam = url.searchParams.get('token');
    const authHeader = req.headers?.authorization;
    const headerToken =
      typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : null;
    const rawToken = tokenParam || headerToken;
    if (rawToken) {
      try {
        const decoded = jwt.verify(rawToken, config.jwtSecret);
        wsUser = { id: Number(decoded.sub), email: decoded.email, role: decoded.role };
      } catch {
        sendJson(ws, {
          type: 'error',
          error: { code: 'UNAUTHORIZED', message: 'Invalid or expired WebSocket token.' },
        });
        ws.close(1008, 'Invalid token');
        return;
      }
    }

    // 1. Register socket immediately WITH buffer so no concurrent live event can be lost
    const client = {
      ws,
      matchId,
      user: wsUser,
      isAlive: true,
      replaying: true,
      lastSentSeq: since,
      buffer: [],
    };
    getRoom(matchId).add(client);

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('close', () => removeClient(client));
    ws.on('error', () => removeClient(client));

    // Confirm match exists before streaming replay
    try {
      const matchRes = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (matchRes.rows.length === 0) {
        sendJson(ws, {
          type: 'error',
          error: { code: 'MATCH_NOT_FOUND', message: `Match "${matchId}" not found.` },
        });
        ws.close(1008, 'Match not found');
        removeClient(client);
        return;
      }
    } catch {
      ws.close(1011, 'Database error');
      removeClient(client);
      return;
    }

    // 2 & 3. Query missed balls, flush buffered balls in order, switch to live
    await replayClient(client, since);
  });

  // Subscribe to post-commit simulator deliveries
  const unsubscribeSim = onBallCommitted(async (matchId, payload) => {
    if (payload.ballEvent) {
      broadcast(matchId, payload.ballEvent);
    }
    if (payload.scoredPredictions && payload.scoredPredictions.length > 0) {
      try {
        const leaderboard = await getLeaderboard(matchId);
        broadcast(matchId, { type: 'leaderboard', leaderboard });
      } catch {
        // Non-fatal
      }
    }
  });

  // Ping every 30s and drop dead sockets
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const client of room) {
        if (!client.isAlive) {
          client.ws.terminate();
          removeClient(client);
          continue;
        }
        client.isAlive = false;
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.ping();
        }
      }
    }
  }, pingIntervalMs);
  heartbeat.unref();

  return {
    broadcast,
    connectionCount(matchId) {
      if (matchId) return rooms.get(matchId)?.size || 0;
      let total = 0;
      for (const r of rooms.values()) total += r.size;
      return total;
    },
    close() {
      clearInterval(heartbeat);
      unsubscribeSim();
      unsubscribeBus();
      if (ownsBus) activeBus?.close();
      for (const room of rooms.values()) {
        for (const client of room) client.ws.close();
      }
      rooms.clear();
      wss.close();
    },
  };
}
