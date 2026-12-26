import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

/**
 * Encodes a Redis command array as a RESP2 bulk-string array frame.
 */
export function encodeRespCommand(args) {
  const parts = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    const bytes = Buffer.byteLength(str, 'utf8');
    parts.push(`$${bytes}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

/**
 * Incremental RESP2 parser tailored for Redis pub/sub frames.
 * Calls `onMessage(value)` for each complete top-level frame.
 */
export function createRespParser(onFrame) {
  let buffer = Buffer.alloc(0);

  function readLine(offset) {
    const idx = buffer.indexOf('\r\n', offset);
    if (idx === -1) return null;
    return { line: buffer.toString('utf8', offset, idx), next: idx + 2 };
  }

  function parseValue(offset) {
    if (offset >= buffer.length) return null;
    const prefix = String.fromCharCode(buffer[offset]);
    if (prefix === '+' || prefix === '-' || prefix === ':') {
      const res = readLine(offset + 1);
      if (!res) return null;
      return { value: res.line, next: res.next };
    }
    if (prefix === '$') {
      const res = readLine(offset + 1);
      if (!res) return null;
      const len = Number(res.line);
      if (len < 0) return { value: null, next: res.next };
      const end = res.next + len;
      if (buffer.length < end + 2) return null;
      return { value: buffer.toString('utf8', res.next, end), next: end + 2 };
    }
    if (prefix === '*') {
      const res = readLine(offset + 1);
      if (!res) return null;
      const count = Number(res.line);
      if (count < 0) return { value: null, next: res.next };
      const items = [];
      let cursor = res.next;
      for (let i = 0; i < count; i++) {
        const item = parseValue(cursor);
        if (!item) return null;
        items.push(item.value);
        cursor = item.next;
      }
      return { value: items, next: cursor };
    }
    // Skip unknown byte
    return { value: null, next: offset + 1 };
  }

  return function push(chunk) {
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const parsed = parseValue(0);
      if (!parsed) break;
      buffer = buffer.subarray(parsed.next);
      onFrame(parsed.value);
    }
  };
}

/**
 * In-memory pub/sub bus matching the Redis bus contract (used for tests & single-node dev).
 */
export function createInMemoryBus() {
  const listeners = new Set();
  return {
    publish(matchId, msg, originId) {
      const raw = JSON.stringify({ matchId, msg, originId });
      queueMicrotask(() => {
        for (const fn of listeners) {
          const parsed = JSON.parse(raw);
          fn(parsed.matchId, parsed.msg, parsed.originId);
        }
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      listeners.clear();
    },
  };
}

/**
 * Lightweight zero-dependency Redis pub/sub bus (supports redis:// and rediss://).
 * Uses two TCP sockets (publisher + subscriber) per instance so the WS hub scales
 * cleanly across multiple Node instances (G1).
 */
export function createRedisBus(redisUrl, { channelPrefix = 'krikbuzz:match:' } = {}) {
  const parsed = new URL(redisUrl);
  const host = parsed.hostname || '127.0.0.1';
  const port = Number(parsed.port || (parsed.protocol === 'rediss:' ? 6380 : 6379));
  const useTls = parsed.protocol === 'rediss:';
  const password = parsed.password ? decodeURIComponent(parsed.password) : null;
  const username = parsed.username ? decodeURIComponent(parsed.username) : null;
  const channel = `${channelPrefix}events`;

  const listeners = new Set();
  let closed = false;
  let pubSock = null;
  let subSock = null;
  let reconnectTimer = null;

  function openSocket(onData, onReady) {
    const connectOpts = { host, port };
    const sock = useTls ? tls.connect(connectOpts) : net.connect(connectOpts);
    sock.setKeepAlive(true);

    sock.on('connect', () => {
      if (password) {
        sock.write(
          username
            ? encodeRespCommand(['AUTH', username, password])
            : encodeRespCommand(['AUTH', password])
        );
      }
      onReady(sock);
    });
    sock.on('data', onData);
    sock.on('error', (err) => {
      console.error('[redisBus] Socket error:', err.message);
    });
    sock.on('close', () => {
      if (!closed && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectAll();
        }, 2000);
        reconnectTimer.unref();
      }
    });
    return sock;
  }

  function connectAll() {
    if (closed) return;
    if (!pubSock || pubSock.destroyed) {
      const pubParser = createRespParser(() => {});
      pubSock = openSocket(pubParser, () => {});
    }
    if (!subSock || subSock.destroyed) {
      const subParser = createRespParser((frame) => {
        if (Array.isArray(frame) && frame[0] === 'message' && typeof frame[2] === 'string') {
          try {
            const payload = JSON.parse(frame[2]);
            for (const fn of listeners) {
              fn(payload.matchId, payload.msg, payload.originId);
            }
          } catch {
            // Ignore malformed pub/sub frames
          }
        }
      });
      subSock = openSocket(subParser, (sock) => {
        sock.write(encodeRespCommand(['SUBSCRIBE', channel]));
      });
    }
  }

  connectAll();

  return {
    id: crypto.randomUUID(),
    publish(matchId, msg, originId) {
      if (closed || !pubSock || pubSock.destroyed) return;
      try {
        const payload = JSON.stringify({ matchId, msg, originId });
        pubSock.write(encodeRespCommand(['PUBLISH', channel, payload]));
      } catch (err) {
        console.error('[redisBus] Publish failed:', err.message);
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      listeners.clear();
      pubSock?.destroy();
      subSock?.destroy();
    },
  };
}
