export default function InningsSummary({ summaries }) {
  if (!summaries || summaries.length === 0) return null;

  const latest = summaries[0];
  if (!latest.highlights || latest.highlights.length === 0) return null;

  return (
    <section className="card summary-card" aria-label={`Innings ${latest.innings} highlights`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem' }}>
        <h2 style={{ fontSize: '0.92rem', margin: 0 }}>
          Game {latest.game} · Innings {latest.innings} Highlights
        </h2>
        <span className="badge badge-ok">Summary</span>
      </div>
      <ul className="summary-list">
        {latest.highlights.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
    </section>
  );
}
