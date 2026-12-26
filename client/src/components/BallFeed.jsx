function formatOutcome(ball) {
  if (ball.wicket) {
    return { label: 'W', desc: `Wicket (${ball.wicket.replace('_', ' ')})`, cls: 'ball-chip chip-wicket' };
  }
  if (ball.extraType === 'wide') {
    return { label: 'WD', desc: `Wide (+${ball.extraRuns})`, cls: 'ball-chip chip-extra' };
  }
  if (ball.extraType === 'noball') {
    return { label: 'NB', desc: `No ball (+${ball.extraRuns})`, cls: 'ball-chip chip-extra' };
  }
  if (ball.runsBat === 6) {
    return { label: '6', desc: 'Six runs', cls: 'ball-chip chip-six' };
  }
  if (ball.runsBat === 4) {
    return { label: '4', desc: 'Four runs', cls: 'ball-chip chip-four' };
  }
  if (ball.runsBat === 0) {
    return { label: '0', desc: 'Dot ball', cls: 'ball-chip' };
  }
  return { label: String(ball.runsBat), desc: `${ball.runsBat} run${ball.runsBat === 1 ? '' : 's'}`, cls: 'ball-chip chip-run' };
}

export default function BallFeed({ balls, loading, error, onRetry }) {
  if (loading && balls.length === 0) {
    return (
      <div aria-busy="true" aria-label="Loading ball-by-ball feed">
        <div className="skeleton" />
        <div className="skeleton" />
        <div className="skeleton" />
      </div>
    );
  }

  if (error && balls.length === 0) {
    return (
      <div className="card state-box" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-primary" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }

  if (balls.length === 0) {
    return (
      <div className="card state-box">
        <p>No deliveries bowled yet. The next ball will appear here live.</p>
      </div>
    );
  }

  return (
    <div className="feed-list" role="log" aria-label="Ball by ball feed">
      {balls.map((ball) => {
        const out = formatOutcome(ball);
        return (
          <article key={ball.seq} className="ball-item">
            <div className="ball-left">
              <span className={out.cls} aria-label={out.desc}>
                {out.label}
              </span>
              <span className="ball-over tabular">
                {ball.over - 1}.{ball.ball}
              </span>
            </div>
            <div className="ball-body">
              <div className="ball-head">
                <span>
                  {ball.bowler} to {ball.batter}
                </span>
                <span className="tabular">
                  {ball.score.runs}/{ball.score.wickets} · #{ball.seq}
                </span>
              </div>
              <p className="ball-text">
                {ball.commentary ? ball.commentary : out.desc}
              </p>
              <div className="ball-meta tabular">
                Innings {ball.innings} · Over {ball.over} · {ball.score.overs} ov
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
