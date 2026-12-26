import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, Link } from 'react-router-dom';
import { apiRequest } from '../api/client.js';
import { useAuth } from '../hooks/useAuth.jsx';
import { useMatchSocket } from '../hooks/useMatchSocket.js';
import Scoreboard from '../components/Scoreboard.jsx';
import BallFeed from '../components/BallFeed.jsx';
import Predictions from '../components/Predictions.jsx';
import Leaderboard from '../components/Leaderboard.jsx';
import Chat from '../components/Chat.jsx';
import AskMatch from '../components/AskMatch.jsx';
import InningsSummary from '../components/InningsSummary.jsx';

const TABS = [
  { id: 'feed', label: 'Feed' },
  { id: 'predict', label: 'Predict' },
  { id: 'leaderboard', label: 'Leaderboard' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
];

const WICKET_ALERT_KEY = 'krikbuzz_wicket_alerts';

function showWicketNotification(ball) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const title = `WICKET! ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} ov)`;
  const how = ball.wicket ? ball.wicket.replace('_', ' ') : 'out';
  const body = `${ball.batter || 'Batter'} is ${how} off ${ball.bowler || 'bowler'}.`;
  const options = {
    body,
    icon: '/icon.svg',
    tag: `wicket-${ball.matchId}-${ball.seq}`,
    data: { url: `/match/${ball.matchId}` },
  };
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready
      .then((reg) => reg.showNotification(title, options))
      .catch(() => {
        try { new Notification(title, options); } catch { /* ignore */ }
      });
  } else {
    try { new Notification(title, options); } catch { /* ignore */ }
  }
}

export default function MatchCentre() {
  const { id } = useParams();
  const { user } = useAuth();
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [lbLoading, setLbLoading] = useState(true);
  const [lbError, setLbError] = useState(null);
  const [myPredictions, setMyPredictions] = useState([]);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatLoading, setChatLoading] = useState(true);
  const [chatError, setChatError] = useState(null);
  const [summaries, setSummaries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [activeTab, setActiveTab] = useState('feed');
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const notificationsSupported = typeof window !== 'undefined' && 'Notification' in window;
  const [wicketAlerts, setWicketAlerts] = useState(() => {
    try {
      return localStorage.getItem(WICKET_ALERT_KEY) === '1' &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted';
    } catch {
      return false;
    }
  });
  const wicketAlertsRef = useRef(wicketAlerts);
  wicketAlertsRef.current = wicketAlerts;
  const tabRefs = useRef([]);

  useEffect(() => {
    const onUp = () => setIsOnline(true);
    const onDown = () => setIsOnline(false);
    window.addEventListener('online', onUp);
    window.addEventListener('offline', onDown);
    return () => {
      window.removeEventListener('online', onUp);
      window.removeEventListener('offline', onDown);
    };
  }, []);

  const toggleWicketAlerts = useCallback(async () => {
    if (!notificationsSupported) return;
    if (wicketAlerts) {
      setWicketAlerts(false);
      try { localStorage.setItem(WICKET_ALERT_KEY, '0'); } catch { /* ignore */ }
      if (user) {
        apiRequest('/api/notifications/subscribe', {
          method: 'DELETE',
          body: JSON.stringify({ matchId: id }),
        }).catch(() => {});
      }
      return;
    }
    const perm =
      Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
    const enabled = perm === 'granted';
    setWicketAlerts(enabled);
    try { localStorage.setItem(WICKET_ALERT_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
    if (enabled && user) {
      apiRequest('/api/notifications/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          matchId: id,
          endpoint: `browser-sw://${window.location.host}/match/${id}/user/${user.id}`,
        }),
      }).catch(() => {});
    }
  }, [notificationsSupported, wicketAlerts, user, id]);

  const loadMatchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [matchRes, ballsRes, sumRes] = await Promise.all([
        apiRequest(`/api/matches/${encodeURIComponent(id)}`),
        apiRequest(`/api/matches/${encodeURIComponent(id)}/balls?since=0`),
        apiRequest(`/api/matches/${encodeURIComponent(id)}/summaries`).catch(() => ({ summaries: [] })),
      ]);
      setMatch(matchRes.match);
      setBalls([...(ballsRes.balls || [])].sort((a, b) => b.seq - a.seq).slice(0, 60));
      setSummaries(sumRes.summaries || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  const refreshMatchMeta = useCallback(async () => {
    try {
      const matchRes = await apiRequest(`/api/matches/${encodeURIComponent(id)}`);
      setMatch(matchRes.match);
    } catch {
      // Keep last known scoreboard state
    }
  }, [id]);

  const loadLeaderboard = useCallback(async () => {
    setLbLoading(true);
    setLbError(null);
    try {
      const lbRes = await apiRequest(`/api/matches/${encodeURIComponent(id)}/leaderboard`);
      setLeaderboard(lbRes.leaderboard || []);
    } catch (err) {
      setLbError(err.message);
    } finally {
      setLbLoading(false);
    }
  }, [id]);

  const loadChat = useCallback(async () => {
    setChatLoading(true);
    setChatError(null);
    try {
      const res = await apiRequest(`/api/matches/${encodeURIComponent(id)}/chat?limit=50`);
      setChatMessages(res.messages || []);
    } catch (err) {
      setChatError(err.message);
    } finally {
      setChatLoading(false);
    }
  }, [id]);

  const loadMyPredictions = useCallback(async () => {
    if (!user) {
      setMyPredictions([]);
      return;
    }
    try {
      const res = await apiRequest(`/api/matches/${encodeURIComponent(id)}/predictions/me`);
      setMyPredictions(res.predictions || []);
    } catch {
      // Non-fatal
    }
  }, [id, user]);

  useEffect(() => {
    loadMatchData();
    loadLeaderboard();
    loadChat();
  }, [loadMatchData, loadLeaderboard, loadChat]);

  useEffect(() => {
    loadMyPredictions();
  }, [loadMyPredictions]);

  const appendChatMessage = useCallback((msg) => {
    if (!msg) return;
    setChatMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg].slice(-100);
    });
  }, []);

  const removeChatMessage = useCallback((messageId) => {
    setChatMessages((prev) => prev.filter((m) => m.id !== messageId));
  }, []);

  const { status: wsStatus } = useMatchSocket(id, match?.lastSeq || 0, {
    onBall: (ball) => {
      setBalls((prev) => {
        if (prev.some((b) => b.seq === ball.seq)) return prev;
        return [ball, ...prev].sort((a, b) => b.seq - a.seq).slice(0, 60);
      });
      setMatch((curr) =>
        curr
          ? {
              ...curr,
              lastSeq: Math.max(curr.lastSeq, ball.seq),
              innings: ball.innings,
              score: ball.score,
            }
          : curr
      );
      if (ball.wicket && wicketAlertsRef.current) {
        showWicketNotification(ball);
      }
      refreshMatchMeta();
    },
    onCommentary: (msg) => {
      setBalls((prev) =>
        prev.map((b) => (b.seq === msg.ballSeq ? { ...b, commentary: msg.text } : b))
      );
    },
    onChat: (msg) => {
      if (msg.message) appendChatMessage(msg.message);
    },
    onChatDeleted: (msg) => {
      if (msg.messageId) removeChatMessage(msg.messageId);
    },
    onLeaderboard: (msg) => {
      if (Array.isArray(msg.leaderboard)) {
        setLeaderboard(msg.leaderboard);
        loadMyPredictions();
      }
    },
    onSummary: (msg) => {
      if (msg && Array.isArray(msg.highlights)) {
        setSummaries((prev) => {
          const filtered = prev.filter(
            (s) => !(s.game === msg.game && s.innings === msg.innings)
          );
          return [{ game: msg.game, innings: msg.innings, highlights: msg.highlights }, ...filtered];
        });
      }
    },
  });

  function onTabKeyDown(e, idx) {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = (idx + 1) % TABS.length;
      setActiveTab(TABS[next].id);
      tabRefs.current[next]?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = (idx - 1 + TABS.length) % TABS.length;
      setActiveTab(TABS[prev].id);
      tabRefs.current[prev]?.focus();
    }
  }

  return (
    <main className="container">
      {loading && !match && (
        <div aria-busy="true" aria-label="Loading match">
          <div className="skeleton" style={{ height: '9rem' }} />
          <div className="skeleton" />
          <div className="skeleton" />
        </div>
      )}

      {!loading && error && !match && (
        <div className="card state-box" role="alert">
          <p>{error}</p>
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'center' }}>
            <button type="button" className="btn btn-primary" onClick={loadMatchData}>
              Retry
            </button>
            <Link to="/" className="btn">All matches</Link>
          </div>
        </div>
      )}

      {!isOnline && (
        <div className="offline-banner" role="status">
          Offline mode — showing cached scorecard. Live updates will resume when you reconnect.
        </div>
      )}

      {match && (
        <>
          <Scoreboard
            match={match}
            wsStatus={wsStatus}
            user={user}
            onSimulated={refreshMatchMeta}
            wicketAlerts={wicketAlerts}
            onToggleWicketAlerts={toggleWicketAlerts}
            notificationsSupported={notificationsSupported}
          />

          <InningsSummary summaries={summaries} />

          <div role="tablist" aria-label="Match sections" className="tablist">
            {TABS.map((t, idx) => (
              <button
                key={t.id}
                ref={(el) => { tabRefs.current[idx] = el; }}
                type="button"
                role="tab"
                id={`tab-${t.id}`}
                aria-selected={activeTab === t.id}
                aria-controls={`panel-${t.id}`}
                tabIndex={activeTab === t.id ? 0 : -1}
                className="tab"
                onClick={() => setActiveTab(t.id)}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <section
            id={`panel-${activeTab}`}
            role="tabpanel"
            aria-labelledby={`tab-${activeTab}`}
          >
            {activeTab === 'feed' && (
              <BallFeed
                balls={balls}
                loading={loading}
                error={error}
                onRetry={loadMatchData}
              />
            )}
            {activeTab === 'predict' && (
              <Predictions
                match={match}
                user={user}
                myPredictions={myPredictions}
                onCreated={(p) => setMyPredictions((prev) => [p, ...prev])}
              />
            )}
            {activeTab === 'leaderboard' && (
              <Leaderboard
                entries={leaderboard}
                loading={lbLoading}
                error={lbError}
                onRetry={loadLeaderboard}
                currentUserId={user?.id}
              />
            )}
            {activeTab === 'chat' && (
              <Chat
                matchId={id}
                messages={chatMessages}
                loading={chatLoading}
                error={chatError}
                onRetry={loadChat}
                user={user}
                onMessageCreated={appendChatMessage}
                onMessageDeleted={removeChatMessage}
              />
            )}
            {activeTab === 'ask' && (
              <AskMatch matchId={id} user={user} />
            )}
          </section>
        </>
      )}
    </main>
  );
}
