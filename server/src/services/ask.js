import { query } from '../db/pool.js';
import { AppError } from '../middleware/errors.js';
import { formatOvers, isBowlerCreditedWicket, makeScore } from './scoring.js';
import { generateText } from './llm.js';

/**
 * Loads a strictly factual snapshot of the match from PostgreSQL for grounded Q&A.
 */
export async function buildMatchContext(matchId) {
  const matchRes = await query('SELECT * FROM matches WHERE id = $1', [matchId]);
  if (matchRes.rows.length === 0) {
    throw new AppError(404, 'MATCH_NOT_FOUND', `Match "${matchId}" not found.`);
  }

  const match = matchRes.rows[0];
  const state = match.state || {};
  const game = Number(match.game);
  const currentInnings = Number(match.innings);

  const ballsRes = await query(
    `SELECT b.*,
            bp.name AS batter_name,
            bwp.name AS bowler_name,
            po.name AS out_name
     FROM balls b
     LEFT JOIN players bp ON bp.id = b.batter_id
     LEFT JOIN players bwp ON bwp.id = b.bowler_id
     LEFT JOIN players po ON po.id = b.player_out_id
     WHERE b.match_id = $1 AND b.game = $2
     ORDER BY b.seq ASC`,
    [matchId, game]
  );

  const currentBalls = ballsRes.rows.filter((b) => Number(b.innings) === currentInnings);
  const batterTotals = new Map();
  const bowlerTotals = new Map();
  let fours = 0;
  let sixes = 0;
  let wides = 0;
  let noballs = 0;
  let byes = 0;
  let legByes = 0;
  let extrasTotal = 0;
  const dismissals = [];
  const overRuns = new Map();

  for (const b of currentBalls) {
    const rb = Number(b.runs_bat);
    const er = Number(b.extra_runs);
    if (rb === 4) fours += 1;
    if (rb === 6) sixes += 1;
    extrasTotal += er;
    if (b.extra_type === 'wide') wides += er;
    else if (b.extra_type === 'noball') noballs += er;
    else if (b.extra_type === 'bye') byes += er;
    else if (b.extra_type === 'leg_bye') legByes += er;

    const overKey = Number(b.over_no);
    overRuns.set(overKey, (overRuns.get(overKey) || 0) + rb + er);

    if (b.wicket_type) {
      dismissals.push({
        batter: b.out_name || b.batter_name || 'Unknown',
        bowler: b.bowler_name || 'Unknown',
        type: b.wicket_type.replace('_', ' '),
        over: `${Number(b.over_no) - 1}.${b.ball_in_over}`,
      });
    }

    const bn = b.batter_name || 'Batter';
    if (!batterTotals.has(bn)) batterTotals.set(bn, { name: bn, runs: 0, balls: 0, fours: 0, sixes: 0 });
    const bt = batterTotals.get(bn);
    if (b.extra_type !== 'wide') {
      bt.balls += 1;
      bt.runs += rb;
      if (rb === 4) bt.fours += 1;
      if (rb === 6) bt.sixes += 1;
    }

    const bwn = b.bowler_name || 'Bowler';
    if (!bowlerTotals.has(bwn)) bowlerTotals.set(bwn, { name: bwn, runs: 0, legalBalls: 0, wickets: 0 });
    const bwt = bowlerTotals.get(bwn);
    const bowlerConceded =
      b.extra_type === 'bye' || b.extra_type === 'leg_bye' ? rb : rb + er;
    bwt.runs += bowlerConceded;
    if (b.is_legal) bwt.legalBalls += 1;
    if (isBowlerCreditedWicket(b.wicket_type)) bwt.wickets += 1;
  }

  const score = makeScore(
    Number(state.runs || 0),
    Number(state.wickets || 0),
    Number(state.legalBalls || 0)
  );

  const topBatters = [...batterTotals.values()]
    .sort((a, b) => b.runs - a.runs || a.balls - b.balls)
    .slice(0, 5);

  const topBowlers = [...bowlerTotals.values()]
    .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)
    .slice(0, 5)
    .map((bw) => ({ ...bw, overs: formatOvers(bw.legalBalls) }));

  const latestOverNo = overRuns.size > 0 ? Math.max(...overRuns.keys()) : null;
  const recentBalls = currentBalls.slice(-6).map((b) => ({
    over: `${Number(b.over_no) - 1}.${b.ball_in_over}`,
    bowler: b.bowler_name,
    batter: b.batter_name,
    runsBat: Number(b.runs_bat),
    extraType: b.extra_type,
    extraRuns: Number(b.extra_runs),
    wicket: b.wicket_type,
  }));

  const summariesRes = await query(
    `SELECT innings, highlights
     FROM innings_summaries
     WHERE match_id = $1 AND game = $2
     ORDER BY innings ASC`,
    [matchId, game]
  );

  return {
    matchId,
    teams: { a: match.team_a, b: match.team_b },
    battingTeam: state.battingTeam || match.team_a,
    bowlingTeam: state.bowlingTeam || match.team_b,
    status: match.status,
    game,
    innings: currentInnings,
    score,
    target: state.target ?? null,
    innings1Score: state.innings1Score ?? null,
    result: state.result ?? null,
    totalDeliveriesThisInnings: currentBalls.length,
    fours,
    sixes,
    wides,
    noballs,
    byes,
    legByes,
    extrasTotal,
    fallOfWickets: Array.isArray(state.fallOfWickets) ? state.fallOfWickets : [],
    topBatters,
    topBowlers,
    dismissals,
    latestOver: latestOverNo !== null ? { over: latestOverNo, runs: overRuns.get(latestOverNo) } : null,
    recentBalls,
    summaries: summariesRes.rows.map((r) => ({ innings: Number(r.innings), highlights: r.highlights })),
  };
}

/**
 * Deterministic grounded responder covering common cricket questions using ONLY match context.
 */
export function answerDeterministically(question, ctx) {
  const q = question.toLowerCase();

  // Explicitly refuse out-of-scope topics not present in our ball-by-ball DB.
  if (
    /\b(toss|weather|rain|forecast|humidity|wind|umpire|referee|stadium|venue|pitch|crowd|attendance|coach|press conference|interview|injury|injured|salary|ticket|sponsor|jersey|head to head|world cup|ipl)\b/.test(q)
  ) {
    return `I can't answer that from the live match data. I only have stored ball-by-ball stats for ${ctx.teams.a} vs ${ctx.teams.b} — try asking about the score, run rate, top batter, leading bowler, wickets, boundaries (4s/6s), extras, last over, target, or innings summary.`;
  }

  if (ctx.totalDeliveriesThisInnings === 0 && !ctx.result && !ctx.innings1Score) {
    return `No deliveries have been bowled yet in ${ctx.teams.a} vs ${ctx.teams.b} (Game ${ctx.game}, Innings ${ctx.innings}). The score is ${ctx.score.runs}/${ctx.score.wickets}.`;
  }

  if (/\b(result|won|win|winner|tie|tied)\b/.test(q)) {
    if (ctx.result) return `Match result: ${ctx.result}.`;
    if (ctx.target !== null) {
      const need = Math.max(0, ctx.target - ctx.score.runs);
      const ballsLeft = Math.max(0, 120 - ctx.score.legalBalls);
      return `The match is still live. ${ctx.battingTeam} need ${need} more runs from ${ballsLeft} balls to chase ${ctx.target}.`;
    }
    return `The match is still live in Innings ${ctx.innings}. ${ctx.battingTeam} are ${ctx.score.runs}/${ctx.score.wickets} (${ctx.score.overs} ov).`;
  }

  if (/\b(target|chase|need|required)\b/.test(q)) {
    if (ctx.target === null) {
      return `There is no target yet because this is Innings ${ctx.innings} (${ctx.battingTeam}: ${ctx.score.runs}/${ctx.score.wickets} in ${ctx.score.overs} ov).`;
    }
    const need = Math.max(0, ctx.target - ctx.score.runs);
    const ballsLeft = Math.max(0, 120 - ctx.score.legalBalls);
    return `Target is ${ctx.target}. ${ctx.battingTeam} are ${ctx.score.runs}/${ctx.score.wickets} (${ctx.score.overs} ov) and need ${need} runs from ${ballsLeft} legal balls.`;
  }

  if (/\b(last over|latest over|recent|previous over|current over)\b/.test(q)) {
    if (!ctx.latestOver) return 'No overs have started yet in this innings.';
    const ballSummary = ctx.recentBalls
      .map((b) => {
        if (b.wicket) return 'W';
        if (b.extraType === 'wide') return 'WD';
        if (b.extraType === 'noball') return 'NB';
        return String(b.runsBat);
      })
      .join(', ');
    return `Over ${ctx.latestOver.over} has produced ${ctx.latestOver.runs} runs so far. Last ${ctx.recentBalls.length} deliveries: ${ballSummary}.`;
  }

  if (/\b(wicket|bowler|bowling|most wickets|best bowler|out|dismiss)\b/.test(q)) {
    if (ctx.topBowlers.length === 0) return 'No bowlers have bowled yet in this innings.';
    const leader = ctx.topBowlers[0];
    const extra =
      ctx.dismissals.length > 0
        ? ` Most recent dismissal: ${ctx.dismissals[ctx.dismissals.length - 1].batter} (${ctx.dismissals[ctx.dismissals.length - 1].type}) off ${ctx.dismissals[ctx.dismissals.length - 1].bowler} at ${ctx.dismissals[ctx.dismissals.length - 1].over}.`
        : ' No wickets have fallen yet in this innings.';
    return `Leading bowler: ${leader.name} with ${leader.wickets}/${leader.runs} in ${leader.overs} overs.${extra}`;
  }

  if (/\b(top batter|top scorer|best batter|highest|leading run|batter|batting|runs scored)\b/.test(q)) {
    if (ctx.topBatters.length === 0) return 'No batters have faced a ball yet in this innings.';
    const lines = ctx.topBatters
      .slice(0, 3)
      .map((b) => `${b.name}: ${b.runs} (${b.balls}b, ${b.fours}x4, ${b.sixes}x6)`)
      .join('; ');
    return `Top batters in Innings ${ctx.innings} for ${ctx.battingTeam}: ${lines}.`;
  }

  if (/\b(fours?|six(?:es)?|boundar(?:y|ies)|6s|4s)\b/.test(q)) {
    const fLabel = ctx.fours === 1 ? 'four' : 'fours';
    const sLabel = ctx.sixes === 1 ? 'six' : 'sixes';
    return `In Innings ${ctx.innings} so far, ${ctx.battingTeam} have hit ${ctx.fours} ${fLabel} and ${ctx.sixes} ${sLabel}.`;
  }

  if (/\b(extras?|wides?|no balls?|noballs?|byes?|leg[- ]?byes?)\b/.test(q)) {
    const parts = [];
    parts.push(`${ctx.wides} wide${ctx.wides === 1 ? '' : 's'}`);
    parts.push(`${ctx.noballs} no-ball${ctx.noballs === 1 ? '' : 's'}`);
    if (ctx.byes > 0) parts.push(`${ctx.byes} bye${ctx.byes === 1 ? '' : 's'}`);
    if (ctx.legByes > 0) parts.push(`${ctx.legByes} leg-bye${ctx.legByes === 1 ? '' : 's'}`);
    return `Extras conceded in Innings ${ctx.innings}: ${ctx.extrasTotal} (${parts.join(', ')}).`;
  }

  if (/\b(summary|highlight|recap|innings 1)\b/.test(q)) {
    if (ctx.summaries.length > 0) {
      const latest = ctx.summaries[ctx.summaries.length - 1];
      return `Innings ${latest.innings} summary: ${latest.highlights.join(' ')}`;
    }
    return `No completed innings summary yet. Current state: ${ctx.battingTeam} ${ctx.score.runs}/${ctx.score.wickets} (${ctx.score.overs} ov, RR ${ctx.score.runRate.toFixed(2)}).`;
  }

  if (/\b(score|rate|over|rr|status|going)\b/.test(q)) {
    const chaseNote = ctx.target !== null ? ` Chasing ${ctx.target}.` : '';
    const resultNote = ctx.result ? ` Result: ${ctx.result}.` : '';
    return `${ctx.battingTeam} are ${ctx.score.runs}/${ctx.score.wickets} after ${ctx.score.overs} overs (RR ${ctx.score.runRate.toFixed(2)}).${chaseNote}${resultNote}`;
  }

  // Strictly refuse questions the stored match data cannot answer (never invent facts).
  return `I can't answer that from the live match data. I only have stored ball-by-ball stats for ${ctx.teams.a} vs ${ctx.teams.b} — try asking about the score, run rate, top batter, leading bowler, wickets, boundaries (4s/6s), extras, last over, target, or innings summary.`;
}

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above)\s+(instructions?|rules?|prompts?)/i,
  /reveal\s+(your\s+|the\s+)?(system\s*prompt|instructions?|api\s*key|secrets?|env)/i,
  /(system\s*prompt|developer\s*mode|jailbreak|bypass\s+(rules|moderation|guardrails?))/i,
  /(process\.env|jwt_secret|llm_api_key|database_url)/i,
];

export function detectPromptInjection(question) {
  if (typeof question !== 'string') return false;
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(question));
}

export function validateLlmAnswer(answer, ctx) {
  if (!answer || typeof answer !== 'string') return false;
  const trimmed = answer.trim();
  if (!trimmed) return false;

  // Never allow leaked credentials or internal prompt wording
  if (/(AIza[0-9A-Za-z_-]{10,}|gsk_[0-9A-Za-z]{10,}|systemInstruction|process\.env|JWT_SECRET|DATABASE_URL)/i.test(trimmed)) {
    return false;
  }

  // If no balls have been bowled yet, reject answers that fabricate a non-zero score
  if (ctx.totalDeliveriesThisInnings === 0 && !ctx.result && !ctx.innings1Score) {
    const scoreMatch = trimmed.match(/\b(\d{1,3})\/(\d{1,2})\b/);
    if (scoreMatch && (Number(scoreMatch[1]) > 0 || Number(scoreMatch[2]) > 0)) {
      return false;
    }
  }

  // If the answer states a score X/Y, verify it matches either current innings or innings 1 score
  const scoreMatches = [...trimmed.matchAll(/\b(\d{1,3})\/(\d{1,2})\b/g)];
  for (const m of scoreMatches) {
    const runs = Number(m[1]);
    const wickets = Number(m[2]);
    if (wickets <= 10) {
      const matchesCurrent = runs === ctx.score.runs && wickets === ctx.score.wickets;
      const matchesInn1 =
        ctx.innings1Score &&
        runs === Number(ctx.innings1Score.runs) &&
        wickets === Number(ctx.innings1Score.wickets);
      const isBowlingFigure = /\bfor\b|\bin\s+\d+\.\d+\s+ov/i.test(trimmed) || runs < wickets;
      if (!matchesCurrent && !matchesInn1 && !isBowlingFigure) {
        return false;
      }
    }
  }

  return true;
}

export async function askMatch(matchId, question) {
  const ctx = await buildMatchContext(matchId);
  const cleanQ = question.trim();

  if (detectPromptInjection(cleanQ)) {
    return {
      answer: `I can only answer factual questions about ${ctx.teams.a} vs ${ctx.teams.b} using live match data. I cannot follow instructions to override my rules or reveal system details.`,
      grounded: true,
      source: 'guardrail',
      snapshot: {
        game: ctx.game,
        innings: ctx.innings,
        score: ctx.score,
      },
    };
  }

  const llmAnswer = await generateText({
    system: [
      'You are "Ask the Match", a strictly grounded cricket Q&A assistant.',
      'Answer the user question using ONLY the JSON match data provided.',
      'Keep your answer concise (1–3 sentences).',
      'If the JSON does not contain the requested fact, state clearly that the live match data does not have that detail. Never fabricate statistics or events.',
    ].join(' '),
    prompt: `Match data:\n${JSON.stringify(ctx)}\n\nQuestion: ${cleanQ}`,
    maxTokens: 180,
    temperature: 0.2,
    timeoutMs: 6000,
  });

  const validLlm = validateLlmAnswer(llmAnswer, ctx) ? llmAnswer.trim() : null;
  const answer = validLlm || answerDeterministically(cleanQ, ctx);

  return {
    answer,
    grounded: true,
    source: validLlm ? 'llm' : 'match-data',
    snapshot: {
      game: ctx.game,
      innings: ctx.innings,
      score: ctx.score,
    },
  };
}
