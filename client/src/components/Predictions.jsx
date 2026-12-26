import { useState } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../api/client.js';

const BUCKETS = [
  { value: '0-5', label: '0–5 runs' },
  { value: '6-10', label: '6–10 runs' },
  { value: '11+', label: '11+ runs' },
];

export default function Predictions({ match, user, myPredictions, onCreated }) {
  const [busy, setBusy] = useState(null);
  const [statusMsg, setStatusMsg] = useState(null);
  const [error, setError] = useState(null);

  const open = match?.openPrediction;
  const picked = open
    ? myPredictions.find((p) => p.innings === open.innings && p.over === open.over && p.game === match.game)
    : null;

  async function submit(bucket) {
    if (!open || !user) return;
    setBusy(bucket);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await apiRequest(`/api/matches/${encodeURIComponent(match.id)}/predictions`, {
        method: 'POST',
        body: JSON.stringify({ innings: open.innings, over: open.over, bucket }),
      });
      onCreated?.(res.prediction);
      setStatusMsg(`Locked in "${bucket}" for Innings ${open.innings}, Over ${open.over}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
        <h2 style={{ fontSize: '1rem', margin: 0 }}>
          {open ? `Predict Innings ${open.innings}, Over ${open.over}` : 'Predictions Closed'}
        </h2>
        <span className={open ? 'badge badge-ok' : 'badge badge-warn'}>
          {open ? 'Open' : 'Locked'}
        </span>
      </div>
      <p className="muted" style={{ margin: '0.35rem 0 0.85rem' }}>
        10 pts for the exact bucket, 3 pts for the adjacent bucket. Locks on the first ball of the over.
      </p>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}
      {statusMsg && (
        <div
          role="status"
          style={{
            background: 'var(--accent-bg)',
            border: '1px solid rgba(16,185,129,0.45)',
            color: '#a7f3d0',
            padding: '0.6rem 0.75rem',
            borderRadius: '8px',
            fontSize: '0.85rem',
            marginBottom: '0.8rem',
          }}
        >
          {statusMsg}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.5rem' }}>
        {BUCKETS.map((b) => {
          const isPicked = picked?.bucket === b.value;
          const disabled = !open || !user || Boolean(picked) || busy !== null;
          return (
            <button
              key={b.value}
              type="button"
              disabled={disabled}
              aria-pressed={isPicked}
              className={isPicked ? 'btn btn-primary' : 'btn'}
              style={{ padding: '0.7rem 0.4rem', flexDirection: 'column' }}
              onClick={() => submit(b.value)}
            >
              <strong>{b.label}</strong>
              {isPicked && <span style={{ fontSize: '0.7rem' }}>Picked</span>}
            </button>
          );
        })}
      </div>

      {!user && (
        <p className="muted" style={{ marginTop: '0.8rem', marginBottom: 0 }}>
          <Link to="/login">Log in</Link> or <Link to="/signup">sign up</Link> to submit your prediction.
        </p>
      )}

      {myPredictions.length > 0 && (
        <div style={{ marginTop: '1rem', borderTop: '1px solid var(--border)', paddingTop: '0.75rem' }}>
          <h3 style={{ fontSize: '0.82rem', textTransform: 'uppercase', color: 'var(--muted)', margin: '0 0 0.5rem' }}>
            Your picks this session
          </h3>
          {myPredictions.slice(0, 6).map((p) => (
            <div
              key={p.id}
              className="tabular"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: '0.85rem',
                padding: '0.3rem 0',
                borderBottom: '1px solid rgba(42,57,90,0.5)',
              }}
            >
              <span>
                Inn {p.innings}, Ov {p.over}: <strong>{p.bucket}</strong>
              </span>
              <span>{p.points === null ? 'Pending' : `+${p.points} pts`}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
