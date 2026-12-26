import { query } from '../db/pool.js';
import { formatOvers, isBowlerCreditedWicket } from './scoring.js';
import { generateText } from './llm.js';
import { onInningsFinished } from '../sim/simulator.js';

export async function computeInningsStats(matchId, game, innings) {
  const res = await query(
    `SELECT b.*,
            bp.name AS batter_name,
            bwp.name AS bowler_name
     FROM balls b
     LEFT JOIN players bp ON bp.id = b.batter_id
     LEFT JOIN players bwp ON bwp.id = b.bowler_id
     WHERE b.match_id = $1 AND b.game = $2 AND b.innings = $3
     ORDER BY b.seq ASC`,
    [matchId, game, innings]
  );

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let fours = 0;
  let sixes = 0;
  let extras = 0;
  const batters = new Map();
  const bowlers = new Map();

  for (const row of res.rows) {
    const rb = Number(row.runs_bat);
    const er = Number(row.extra_runs);
    runs += rb + er;
    extras += er;
    if (rb === 4) fours += 1;
    if (rb === 6) sixes += 1;
    if (row.wicket_type) wickets += 1;
    if (row.is_legal) legalBalls += 1;

    const bKey = row.batter_name || `Batter ${row.batter_id}`;
    if (!batters.has(bKey)) batters.set(bKey, { name: bKey, runs: 0, balls: 0, fours: 0, sixes: 0 });
    const bStat = batters.get(bKey);
    if (row.extra_type !== 'wide') {
      bStat.balls += 1;
      bStat.runs += rb;
      if (rb === 4) bStat.fours += 1;
      if (rb === 6) bStat.sixes += 1;
    }

    const bwKey = row.bowler_name || `Bowler ${row.bowler_id}`;
    if (!bowlers.has(bwKey)) bowlers.set(bwKey, { name: bwKey, runs: 0, legalBalls: 0, wickets: 0 });
    const bwStat = bowlers.get(bwKey);
    bwStat.runs += rb + er;
    if (row.is_legal) bwStat.legalBalls += 1;
    if (isBowlerCreditedWicket(row.wicket_type)) bwStat.wickets += 1;
  }

  const topBatter = [...batters.values()].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const topBowler = [...bowlers.values()].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] || null;
  const runRate = legalBalls > 0 ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0;

  return {
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate,
    fours,
    sixes,
    extras,
    topBatter,
    topBowler,
  };
}

export function buildFallbackHighlights(info, stats) {
  const highlights = [
    `${info.battingTeam} posted ${stats.runs}/${stats.wickets} in ${stats.overs} overs (RR ${stats.runRate.toFixed(2)}, ${stats.fours} fours, ${stats.sixes} sixes, ${stats.extras} extras).`,
  ];

  if (stats.topBatter) {
    highlights.push(
      `Top scorer: ${stats.topBatter.name} with ${stats.topBatter.runs} (${stats.topBatter.balls}b, ${stats.topBatter.fours}x4, ${stats.topBatter.sixes}x6).`
    );
  } else {
    highlights.push(`Total boundaries hit: ${stats.fours} fours and ${stats.sixes} sixes.`);
  }

  if (stats.topBowler) {
    highlights.push(
      `Best bowling: ${stats.topBowler.name} took ${stats.topBowler.wickets}/${stats.topBowler.runs} in ${formatOvers(stats.topBowler.legalBalls)} overs.`
    );
  } else {
    highlights.push(`Extras conceded by ${info.bowlingTeam}: ${stats.extras}.`);
  }

  return highlights.slice(0, 3);
}

export async function generateAndStoreInningsSummary(info) {
  const { matchId, game, innings } = info;
  const stats = await computeInningsStats(matchId, game, innings);

  let highlights = null;
  const llmReply = await generateText({
    system:
      'Summarize a completed cricket innings in EXACTLY 3 short factual bullet points. Use ONLY the provided JSON stats. Output a JSON array of 3 strings only.',
    prompt: JSON.stringify({
      battingTeam: info.battingTeam,
      bowlingTeam: info.bowlingTeam,
      innings,
      stats,
    }),
    maxTokens: 220,
    temperature: 0.3,
    timeoutMs: 6000,
  });

  if (llmReply) {
    try {
      const match = llmReply.match(/\[[\s\S]*\]/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (Array.isArray(parsed) && parsed.length > 0) {
          highlights = parsed
            .filter((item) => typeof item === 'string' && item.trim())
            .map((item) => item.trim().slice(0, 220))
            .slice(0, 3);
        }
      }
    } catch {
      highlights = null;
    }
  }

  if (!highlights || highlights.length === 0) {
    highlights = buildFallbackHighlights(info, stats);
  }

  await query(
    `INSERT INTO innings_summaries (match_id, game, innings, highlights)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (match_id, game, innings)
     DO UPDATE SET highlights = EXCLUDED.highlights`,
    [matchId, game, innings, JSON.stringify(highlights)]
  );

  return {
    type: 'summary',
    matchId,
    game,
    innings,
    highlights,
  };
}

export async function getInningsSummaries(matchId) {
  const res = await query(
    `SELECT game, innings, highlights
     FROM innings_summaries
     WHERE match_id = $1
     ORDER BY game DESC, innings ASC
     LIMIT 20`,
    [matchId]
  );

  return res.rows.map((row) => ({
    game: Number(row.game),
    innings: Number(row.innings),
    highlights: Array.isArray(row.highlights) ? row.highlights : [],
  }));
}

export function registerInningsSummaries(broadcastFn) {
  return onInningsFinished(async (info) => {
    try {
      const evt = await generateAndStoreInningsSummary(info);
      if (evt && typeof broadcastFn === 'function') {
        broadcastFn(info.matchId, evt);
      }
    } catch (err) {
      console.error('[summaries] Failed to build innings summary:', err.message);
    }
  });
}
