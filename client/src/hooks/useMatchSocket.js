import { useEffect, useRef, useState } from 'react';

/**
 * WebSocket hook implementing Section 6 client rules:
 * - Connects to /ws?matchId=<id>&since=<lastSeq>
 * - Tracks lastSeq and ignores any ball with seq <= lastSeq
 * - Reconnects automatically on a sequence gap (seq > lastSeq + 1)
 * - Uses exponential backoff and exposes connection status ('connecting' | 'connected' | 'reconnecting')
 */
export function useMatchSocket(matchId, initialLastSeq = 0, handlers = {}) {
  const [status, setStatus] = useState('connecting');
  const lastSeqRef = useRef(Number(initialLastSeq) || 0);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (Number(initialLastSeq) > lastSeqRef.current) {
      lastSeqRef.current = Number(initialLastSeq);
    }
  }, [initialLastSeq]);

  useEffect(() => {
    if (!matchId) return undefined;

    let disposed = false;
    let ws = null;
    let reconnectTimer = null;
    let attempt = 0;

    function buildUrl() {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeqRef.current}`;
    }

    function scheduleReconnect() {
      if (disposed || reconnectTimer) return;
      setStatus('reconnecting');
      const delay = Math.min(10000, 500 * Math.pow(2, attempt));
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    }

    function connect() {
      if (disposed) return;
      setStatus(attempt === 0 ? 'connecting' : 'reconnecting');

      ws = new WebSocket(buildUrl());

      ws.onopen = () => {
        attempt = 0;
        setStatus('connected');
      };

      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === 'ball') {
          const seq = Number(msg.seq);
          if (seq <= lastSeqRef.current) return;

          // Detect a sequence gap -> reconnect cleanly from lastSeq to replay missing balls
          if (lastSeqRef.current > 0 && seq > lastSeqRef.current + 1) {
            ws.close();
            scheduleReconnect();
            return;
          }

          lastSeqRef.current = seq;
          handlersRef.current.onBall?.(msg);
          return;
        }

        if (msg.type === 'commentary') handlersRef.current.onCommentary?.(msg);
        else if (msg.type === 'chat') handlersRef.current.onChat?.(msg);
        else if (msg.type === 'chat_deleted') handlersRef.current.onChatDeleted?.(msg);
        else if (msg.type === 'leaderboard') handlersRef.current.onLeaderboard?.(msg);
        else if (msg.type === 'summary') handlersRef.current.onSummary?.(msg);
      };

      ws.onclose = () => {
        if (!disposed) scheduleReconnect();
      };

      ws.onerror = () => {
        ws?.close();
      };
    }

    const handleOnline = () => {
      if (ws?.readyState !== WebSocket.OPEN) {
        attempt = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        connect();
      }
    };

    window.addEventListener('online', handleOnline);
    connect();

    return () => {
      disposed = true;
      window.removeEventListener('online', handleOnline);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [matchId]);

  return { status, lastSeqRef };
}
