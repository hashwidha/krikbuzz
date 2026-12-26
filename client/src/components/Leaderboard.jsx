export default function Leaderboard({ entries, loading, error, onRetry, currentUserId }) {
  if (loading) {
    return (
      <div aria-busy="true" aria-label="Loading leaderboard">
        <div className="skeleton" />
        <div className="skeleton" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="card state-box" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-primary" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }

  if (!entries || entries.length === 0) {
    return (
      <div className="card state-box">
        <p>No scored predictions yet. Be the first on the leaderboard!</p>
      </div>
    );
  }

  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
        <caption className="sr-only">Match prediction leaderboard</caption>
        <thead>
          <tr style={{ background: 'var(--surface-2)', color: 'var(--muted)', textAlign: 'left' }}>
            <th style={{ padding: '0.6rem 0.85rem' }}>Rank</th>
            <th style={{ padding: '0.6rem 0.5rem' }}>Fan</th>
            <th style={{ padding: '0.6rem 0.85rem', textAlign: 'right' }}>Points</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((row) => {
            const isMe = currentUserId && row.userId === currentUserId;
            return (
              <tr
                key={row.userId}
                style={{
                  borderTop: '1px solid var(--border)',
                  background: isMe ? 'var(--accent-bg)' : 'transparent',
                }}
              >
                <td className="tabular" style={{ padding: '0.6rem 0.85rem', fontWeight: 700 }}>
                  #{row.rank}
                </td>
                <td style={{ padding: '0.6rem 0.5rem' }}>
                  {row.name}
                  {isMe ? ' (you)' : ''}
                </td>
                <td className="tabular" style={{ padding: '0.6rem 0.85rem', textAlign: 'right', fontWeight: 800 }}>
                  {row.points}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
