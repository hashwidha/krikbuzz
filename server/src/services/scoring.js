export const MAX_OVERS = 20;
export const MAX_WICKETS = 10;
export const MAX_BALLS_PER_BOWLER = 24; // 4 overs
export const BUCKETS = ['0-5', '6-10', '11+'];

/**
 * Exact starting outcome weights from Section 7:
 * dot 35%, 1 run 30%, 2 runs 8%, 3 runs 1%, four 11%, six 5%, wicket 5%, wide 4%, no-ball 1%.
 */
export const OUTCOME_WEIGHTS = [
  { outcome: 'dot', weight: 35 },
  { outcome: '1', weight: 30 },
  { outcome: '2', weight: 8 },
  { outcome: '3', weight: 1 },
  { outcome: '4', weight: 11 },
  { outcome: '6', weight: 5 },
  { outcome: 'wicket', weight: 5 },
  { outcome: 'wide', weight: 4 },
  { outcome: 'noball', weight: 1 },
];

const WICKET_TYPES = ['caught', 'bowled', 'lbw', 'stumped', 'run_out'];

export function formatOvers(legalBalls) {
  const completed = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  return `${completed}.${rem}`;
}

export function calcRunRate(runs, legalBalls) {
  if (legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

export function makeScore(runs, wickets, legalBalls) {
  return {
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calcRunRate(runs, legalBalls),
  };
}

export function bucketForRuns(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/**
 * Picks a delivery outcome strictly from the Section 7 weight table.
 * Accepts an injectable `rng` function (0..1) for deterministic testing.
 */
export function pickDeliveryOutcome(rng = Math.random) {
  const r = rng() * 100;
  let acc = 0;
  for (const entry of OUTCOME_WEIGHTS) {
    acc += entry.weight;
    if (r < acc) return entry.outcome;
  }
  return 'dot';
}

export function outcomeToBallNumbers(outcome, rng = Math.random) {
  switch (outcome) {
    case 'dot':
      return { isLegal: true, runsBat: 0, extraRuns: 0, extraType: null, wicketType: null };
    case '1':
      return { isLegal: true, runsBat: 1, extraRuns: 0, extraType: null, wicketType: null };
    case '2':
      return { isLegal: true, runsBat: 2, extraRuns: 0, extraType: null, wicketType: null };
    case '3':
      return { isLegal: true, runsBat: 3, extraRuns: 0, extraType: null, wicketType: null };
    case '4':
      return { isLegal: true, runsBat: 4, extraRuns: 0, extraType: null, wicketType: null };
    case '6':
      return { isLegal: true, runsBat: 6, extraRuns: 0, extraType: null, wicketType: null };
    case 'wide':
      return { isLegal: false, runsBat: 0, extraRuns: 1, extraType: 'wide', wicketType: null };
    case 'noball':
      return { isLegal: false, runsBat: 0, extraRuns: 1, extraType: 'noball', wicketType: null };
    case 'bye':
      return { isLegal: true, runsBat: 0, extraRuns: 1, extraType: 'bye', wicketType: null };
    case 'leg_bye':
      return { isLegal: true, runsBat: 0, extraRuns: 1, extraType: 'leg_bye', wicketType: null };
    case 'wicket': {
      const wicketType = WICKET_TYPES[Math.floor(rng() * WICKET_TYPES.length)] || 'caught';
      return { isLegal: true, runsBat: 0, extraRuns: 0, extraType: null, wicketType };
    }
    default: {
      if (typeof outcome === 'string') {
        const byeMatch = outcome.match(/^(bye|leg_bye)_(\d+)$/);
        if (byeMatch) {
          const runs = Math.max(1, Math.min(6, Number(byeMatch[2])));
          return { isLegal: true, runsBat: 0, extraRuns: runs, extraType: byeMatch[1], wicketType: null };
        }
      }
      return { isLegal: true, runsBat: 0, extraRuns: 0, extraType: null, wicketType: null };
    }
  }
}

export function isBowlerCreditedWicket(wicketType) {
  if (!wicketType) return false;
  return wicketType !== 'run_out';
}

/**
 * Computes the open prediction window for the current match state:
 * The earliest over of the current innings whose first delivery has NOT been bowled.
 */
export function computeOpenPrediction(matchRow) {
  if (!matchRow || matchRow.status !== 'live') return null;
  const state = matchRow.state || {};
  const startedOver = Number(state.startedOver || 0);
  const nextOver = startedOver + 1;
  if (nextOver > MAX_OVERS) return null;
  return {
    innings: Number(matchRow.innings || 1),
    over: nextOver,
  };
}

/**
 * Builds an exact scoreboard from stored ball rows (used by tests & verification).
 */
export function computeScoreFromBalls(balls) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  for (const b of balls) {
    runs += Number(b.runs_bat ?? b.runsBat ?? 0) + Number(b.extra_runs ?? b.extraRuns ?? 0);
    if (b.wicket_type || b.wicket) wickets += 1;
    if (b.is_legal ?? b.isLegal) legalBalls += 1;
  }
  return makeScore(runs, wickets, legalBalls);
}

export function serializeBallRow(row, playerMap = null) {
  const batterName =
    row.batter_name || (playerMap && row.batter_id ? playerMap.get(Number(row.batter_id)) : null) || null;
  const bowlerName =
    row.bowler_name || (playerMap && row.bowler_id ? playerMap.get(Number(row.bowler_id)) : null) || null;

  return {
    type: 'ball',
    seq: Number(row.seq),
    matchId: row.match_id,
    game: Number(row.game),
    innings: Number(row.innings),
    over: Number(row.over_no),
    ball: Number(row.ball_in_over),
    isLegal: Boolean(row.is_legal),
    batter: batterName,
    bowler: bowlerName,
    runsBat: Number(row.runs_bat),
    extraRuns: Number(row.extra_runs),
    extraType: row.extra_type || null,
    wicket: row.wicket_type || null,
    score: row.score,
    commentary: row.commentary ?? null,
  };
}
