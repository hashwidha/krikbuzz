import { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../api/client.js';

export default function Matches() {
  const [matches, setMatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const loadMatches = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest('/api/matches');
      setMatches(data.matches || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMatches();
  }, [loadMatches]);

  return (
    <main className="container">
      <h1 style={{ fontSize: '1.35rem', margin: '0.25rem 0 0.85rem' }}>Live Matches</h1>

      {loading && (
        <div aria-busy="true" aria-label="Loading matches">
          <div className="skeleton" />
          <div className="skeleton" />
        </div>
      )}

      {!loading && error && (
        <div className="card state-box" role="alert">
          <p>{error}</p>
          <button type="button" className="btn btn-primary" onClick={loadMatches}>
            Retry
          </button>
        </div>
      )}

      {!loading && !error && matches.length === 0 && (
        <div className="card state-box">
          <p>No matches available right now.</p>
          <button type="button" className="btn" onClick={loadMatches}>
            Refresh
          </button>
        </div>
      )}

      {!loading && !error && matches.length > 0 && (
        <div className="match-list">
          {matches.map((m) => (
            <Link key={m.id} to={`/match/${m.id}`} className="match-card">
              <div className="match-card-top">
                <span className={m.status === 'live' ? 'badge badge-live' : 'badge badge-warn'}>
                  <span className={m.status === 'live' ? 'dot dot-pulse' : 'dot'} aria-hidden="true" />
                  {m.status === 'live' ? 'Live' : m.status}
                </span>
                <span className="muted tabular" style={{ fontSize: '0.75rem' }}>
                  Ball #{m.lastSeq}
                </span>
              </div>
              <p className="match-teams">
                {m.teams.a} vs {m.teams.b}
              </p>
              <p className="match-score-line tabular">
                {m.score.runs}/{m.score.wickets}{' '}
                <span className="muted" style={{ fontWeight: 600 }}>
                  ({m.score.overs} ov · RR {Number(m.score.runRate).toFixed(2)})
                </span>
              </p>
              {m.openPrediction && (
                <p className="muted" style={{ margin: '0.45rem 0 0', fontSize: '0.78rem' }}>
                  Prediction open: Innings {m.openPrediction.innings}, Over {m.openPrediction.over}
                </p>
              )}
            </Link>
          ))}
        </div>
      )}
    </main>
  );
}
