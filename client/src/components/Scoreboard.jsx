import { useState } from 'react';
import { apiRequest } from '../api/client.js';

export default function Scoreboard({
  match,
  wsStatus,
  user,
  onSimulated,
  wicketAlerts = false,
  onToggleWicketAlerts,
  notificationsSupported = false,
}) {
  const [simBusy, setSimBusy] = useState(false);
  const [simError, setSimError] = useState(null);

  if (!match) return null;

  const { score, teams, batters = [], bowler, status, innings, target, result, paused } = match;

  async function runAction(action) {
    setSimBusy(true);
    setSimError(null);
    try {
      await apiRequest(`/api/matches/${encodeURIComponent(match.id)}/simulate`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      onSimulated?.();
    } catch (err) {
      setSimError(err.message);
    } finally {
      setSimBusy(false);
    }
  }

  const connLabel =
    wsStatus === 'connected'
      ? `Synced #${match.lastSeq}`
      : wsStatus === 'reconnecting'
        ? 'Reconnecting'
        : 'Connecting';

  const connClass =
    wsStatus === 'connected' ? 'badge badge-ok' : 'badge badge-warn';

  return (
    <section className="scoreboard" aria-label="Live match scoreboard">
      <div className="sb-top">
        <p className="sb-teams">
          {teams.a} vs {teams.b} · Inn {innings}
        </p>
        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
          <span className={status === 'live' ? 'badge badge-live' : 'badge badge-warn'}>
            <span className={status === 'live' ? 'dot dot-pulse' : 'dot'} aria-hidden="true" />
            {status === 'live' ? (paused ? 'Paused' : 'Live') : 'Result'}
          </span>
          <span className={connClass} aria-live="polite">
            {connLabel}
          </span>
          {notificationsSupported && onToggleWicketAlerts && (
            <button
              type="button"
              className={wicketAlerts ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
              aria-pressed={wicketAlerts}
              onClick={onToggleWicketAlerts}
            >
              {wicketAlerts ? 'Wicket Alerts On' : 'Wicket Alerts'}
            </button>
          )}
        </div>
      </div>

      <div className="sb-score-row" aria-live="polite" aria-atomic="true">
        <span className="sb-score tabular">
          {score.runs}/{score.wickets}
        </span>
        <span className="sb-overs tabular">({score.overs} ov)</span>
        <span className="muted" style={{ fontWeight: 600 }}>
          {match.battingTeam}
        </span>
      </div>

      <div className="sb-meta tabular">
        <span>Run rate: <strong>{Number(score.runRate).toFixed(2)}</strong></span>
        {target !== null && <span>Target: <strong>{target}</strong></span>}
        {result && <span>Result: <strong>{result}</strong></span>}
      </div>

      <div className="sb-players">
        <div>
          {batters.map((b) => (
            <div key={b.id} className="sb-player-row tabular">
              <span>
                {b.name}
                {b.onStrike ? ' * (on strike)' : ''}
              </span>
              <strong>
                {b.runs} ({b.balls})
              </strong>
            </div>
          ))}
        </div>
        {bowler && (
          <div className="sb-player-row tabular" style={{ alignItems: 'center' }}>
            <span>Bowler: {bowler.name}</span>
            <strong>
              {bowler.wickets}/{bowler.runs} ({Math.floor(bowler.legalBalls / 6)}.{bowler.legalBalls % 6})
            </strong>
          </div>
        )}
      </div>

      {user?.role === 'admin' && (
        <div className="sb-admin" aria-label="Admin simulator controls">
          <span className="muted" style={{ fontSize: '0.72rem', fontWeight: 700 }}>ADMIN:</span>
          <button type="button" className="btn btn-sm" disabled={simBusy} onClick={() => runAction('step')}>
            Step
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={simBusy}
            onClick={() => runAction(paused ? 'resume' : 'pause')}
          >
            {paused ? 'Resume' : 'Pause'}
          </button>
          <button type="button" className="btn btn-sm" disabled={simBusy} onClick={() => runAction('reset')}>
            Reset
          </button>
          {simError && <span style={{ color: '#fecdd3', fontSize: '0.75rem' }}>{simError}</span>}
        </div>
      )}
    </section>
  );
}
