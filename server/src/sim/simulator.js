import { withTransaction } from '../db/pool.js';
import { buildInitialInningsState } from '../db/seed.js';
import {
  MAX_BALLS_PER_BOWLER,
  MAX_OVERS,
  MAX_WICKETS,
  isBowlerCreditedWicket,
  makeScore,
  outcomeToBallNumbers,
  pickDeliveryOutcome,
  serializeBallRow,
} from '../services/scoring.js';

const SIM_INTERVAL_MS = 2000;

let timer = null;
let ticking = false;
const postCommitListeners = new Set();
const overFinishedHooks = new Set();
const inningsFinishedHooks = new Set();

export function onBallCommitted(listener) {
  postCommitListeners.add(listener);
  return () => postCommitListeners.delete(listener);
}

export function onOverFinished(hook) {
  overFinishedHooks.add(hook);
  return () => overFinishedHooks.delete(hook);
}

export function onInningsFinished(hook) {
  inningsFinishedHooks.add(hook);
  return () => inningsFinishedHooks.delete(hook);
}

function chooseNextBowler(bowlers, bowlerBalls, lastOverBowlerId) {
  const notLast = bowlers.filter((b) => Number(b.id) !== Number(lastOverBowlerId));
  const eligible = notLast.filter(
    (b) => Number(bowlerBalls[String(b.id)] || 0) < MAX_BALLS_PER_BOWLER
  );
  const pool = eligible.length > 0 ? eligible : notLast;
  if (pool.length === 0) return bowlers[0];
  // Prefer bowlers with fewest overs bowled so all 5+ bowlers share the load fairly
  pool.sort(
    (a, b) => Number(bowlerBalls[String(a.id)] || 0) - Number(bowlerBalls[String(b.id)] || 0)
  );
  return pool[0];
}

function ensureBatterStat(stats, playerId, name) {
  const key = String(playerId);
  if (!stats[key]) {
    stats[key] = { id: Number(playerId), name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false };
  }
  return stats[key];
}

function ensureBowlerStat(stats, playerId, name) {
  const key = String(playerId);
  if (!stats[key]) {
    stats[key] = { id: Number(playerId), name, legalBalls: 0, runs: 0, wickets: 0 };
  }
  return stats[key];
}

async function loadPlayers(client, matchId) {
  const res = await client.query(
    'SELECT id, team, name, batting_order, is_bowler FROM players WHERE match_id = $1 ORDER BY batting_order ASC',
    [matchId]
  );
  return res.rows;
}

/**
 * Executes a single simulated delivery inside one PostgreSQL transaction:
 * 1. Locks the match row (`SELECT ... FOR UPDATE`).
 * 2. Advances innings / new game if prior innings ended.
 * 3. Increments `last_seq` (never resets across games).
 * 4. Inserts the ball row into `balls`.
 * 5. Updates `matches.state`, `innings`, `game`, `last_seq`, and runs over-end scoring hooks.
 * 6. Emits post-commit event ONLY after COMMIT succeeds.
 */
export async function stepDelivery(matchId = 'demo', { outcome = null, rng = Math.random, ignorePaused = false } = {}) {
  const eventPayload = await withTransaction(async (client) => {
    const lockRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [
      matchId,
    ]);
    if (lockRes.rows.length === 0) return { notFound: true };

    const match = lockRes.rows[0];
    let state = { ...(match.state || {}) };
    if (state.paused && !ignorePaused) return { skipped: true };

    const players = await loadPlayers(client, matchId);
    const playerById = new Map(players.map((p) => [Number(p.id), p]));
    const teamAPlayers = players.filter((p) => p.team === match.team_a);
    const teamBPlayers = players.filter((p) => p.team === match.team_b);

    let game = Number(match.game);
    let innings = Number(match.innings);
    let lastSeq = Number(match.last_seq);
    let status = match.status;

    // Ensure valid initialized state
    if (!state.strikerId || !state.battingTeam) {
      const init = buildInitialInningsState(
        match.team_a,
        match.team_b,
        teamAPlayers,
        teamBPlayers.filter((p) => p.is_bowler)
      );
      state = { ...init, paused: Boolean(state.paused) };
    }

    // If previous match finished, start a fresh game while keeping `last_seq` increasing forever
    if (status === 'completed') {
      game += 1;
      innings = 1;
      status = 'live';
      const batFirst = game % 2 === 1 ? match.team_a : match.team_b;
      const bowlFirst = batFirst === match.team_a ? match.team_b : match.team_a;
      const batSquad = batFirst === match.team_a ? teamAPlayers : teamBPlayers;
      const bowlSquad = (bowlFirst === match.team_a ? teamAPlayers : teamBPlayers).filter(
        (p) => p.is_bowler
      );
      state = {
        ...buildInitialInningsState(batFirst, bowlFirst, batSquad, bowlSquad),
        paused: Boolean(state.paused),
      };
    }

    const battingSquad = state.battingTeam === match.team_a ? teamAPlayers : teamBPlayers;
    const bowlingSquad = (state.bowlingTeam === match.team_a ? teamAPlayers : teamBPlayers).filter(
      (p) => p.is_bowler
    );

    const overNo = Math.floor(Number(state.legalBalls) / 6) + 1;
    const ballInOver = (Number(state.legalBalls) % 6) + 1;

    // Pick bowler at start of over (no consecutive overs, max 4 overs each)
    let bowlerId = state.currentBowlerId ? Number(state.currentBowlerId) : null;
    if (!bowlerId || (Number(state.legalBalls) % 6 === 0 && Number(state.startedOver) < overNo)) {
      const picked = chooseNextBowler(bowlingSquad, state.bowlerBalls || {}, state.lastOverBowlerId);
      bowlerId = Number(picked.id);
    }

    const strikerId = Number(state.strikerId);
    const nonStrikerId = Number(state.nonStrikerId);
    const striker = playerById.get(strikerId);
    const bowler = playerById.get(bowlerId);

    const chosenOutcome = outcome || pickDeliveryOutcome(rng);
    const ballNums = outcomeToBallNumbers(chosenOutcome, rng);
    const totalBallRuns = ballNums.runsBat + ballNums.extraRuns;
    const playerOutId = ballNums.wicketType ? strikerId : null;

    const newRuns = Number(state.runs) + totalBallRuns;
    const newWickets = Number(state.wickets) + (ballNums.wicketType ? 1 : 0);
    const newLegalBalls = Number(state.legalBalls) + (ballNums.isLegal ? 1 : 0);
    const score = makeScore(newRuns, newWickets, newLegalBalls);

    const nextSeq = lastSeq + 1;

    const insertRes = await client.query(
      `INSERT INTO balls (
         match_id, seq, game, innings, over_no, ball_in_over, is_legal,
         batter_id, non_striker_id, bowler_id,
         runs_bat, extra_runs, extra_type, wicket_type, player_out_id,
         score, commentary
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10,
         $11, $12, $13, $14, $15,
         $16::jsonb, NULL
       )
       RETURNING *`,
      [
        matchId,
        nextSeq,
        game,
        innings,
        overNo,
        ballInOver,
        ballNums.isLegal,
        strikerId,
        nonStrikerId,
        bowlerId,
        ballNums.runsBat,
        ballNums.extraRuns,
        ballNums.extraType,
        ballNums.wicketType,
        playerOutId,
        JSON.stringify(score),
      ]
    );

    // Update batter & bowler stats cleanly inside JSONB state
    const batterStats = { ...(state.batterStats || {}) };
    const bowlerStats = { ...(state.bowlerStats || {}) };
    const bowlerBalls = { ...(state.bowlerBalls || {}) };

    const bStat = ensureBatterStat(batterStats, strikerId, striker?.name || 'Batter');
    if (ballNums.extraType !== 'wide') {
      bStat.balls += 1;
      bStat.runs += ballNums.runsBat;
      if (ballNums.runsBat === 4) bStat.fours += 1;
      if (ballNums.runsBat === 6) bStat.sixes += 1;
    }
    if (ballNums.wicketType) bStat.out = true;

    const bwStat = ensureBowlerStat(bowlerStats, bowlerId, bowler?.name || 'Bowler');
    // Byes and leg-byes are team extras and are NOT charged to the bowler's runs conceded.
    const bowlerConceded =
      ballNums.extraType === 'bye' || ballNums.extraType === 'leg_bye'
        ? ballNums.runsBat
        : totalBallRuns;
    bwStat.runs += bowlerConceded;
    if (ballNums.isLegal) {
      bwStat.legalBalls += 1;
      bowlerBalls[String(bowlerId)] = Number(bowlerBalls[String(bowlerId)] || 0) + 1;
    }
    // Run-outs are NOT credited to the bowler (Section 7)
    if (isBowlerCreditedWicket(ballNums.wicketType)) {
      bwStat.wickets += 1;
    }

    const fallOfWickets = Array.isArray(state.fallOfWickets) ? [...state.fallOfWickets] : [];
    if (ballNums.wicketType) {
      fallOfWickets.push({
        wicketNo: newWickets,
        score: newRuns,
        overs: score.overs,
        batter: striker?.name || 'Batter',
        wicketType: ballNums.wicketType,
        bowler: bowler?.name || 'Bowler',
      });
    }

    // Track highest over that has had at least one delivery bowled (locks predictions immediately)
    let nextStrikerId = strikerId;
    let nextNonStrikerId = nonStrikerId;
    let nextBatterIdx = Number(state.nextBatterIdx || 2);
    let lastOverBowlerId = state.lastOverBowlerId;
    let currentBowlerId = bowlerId;
    let startedOver = Math.max(Number(state.startedOver || 0), overNo);

    // Rotate strike on odd runs off the bat, or odd bye/leg-bye runs
    const runningRuns =
      ballNums.runsBat +
      (ballNums.extraType === 'bye' || ballNums.extraType === 'leg_bye' ? ballNums.extraRuns : 0);
    if (runningRuns % 2 === 1) {
      [nextStrikerId, nextNonStrikerId] = [nextNonStrikerId, nextStrikerId];
    }

    // Bring in next batter on wicket
    if (ballNums.wicketType && nextBatterIdx < battingSquad.length) {
      const incoming = battingSquad[nextBatterIdx];
      nextBatterIdx += 1;
      // Put incoming batter at striker's end (non-striker stays)
      nextStrikerId = Number(incoming.id);
      ensureBatterStat(batterStats, incoming.id, incoming.name);
    }

    // End-of-over strike rotation & bowler reset
    const overEndedByBalls = ballNums.isLegal && ballInOver === 6;
    if (overEndedByBalls) {
      [nextStrikerId, nextNonStrikerId] = [nextNonStrikerId, nextStrikerId];
      lastOverBowlerId = bowlerId;
      currentBowlerId = null;
    }

    // Check innings end: 20 overs, 10 wickets, or chase target passed
    const chasePassed =
      innings === 2 && state.target !== null && newRuns >= Number(state.target);
    const inningsEnded =
      newLegalBalls >= MAX_OVERS * 6 || newWickets >= MAX_WICKETS || chasePassed;

    // Score predictions for this over when it ends OR when the innings ends mid-over (Section 8)
    let scoredPredictions = [];
    if (overEndedByBalls || inningsEnded) {
      const overRunsRes = await client.query(
        `SELECT COALESCE(SUM(runs_bat + extra_runs), 0)::int AS total
         FROM balls
         WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4`,
        [matchId, game, innings, overNo]
      );
      const overRuns = Number(overRunsRes.rows[0]?.total || 0);
      for (const hook of overFinishedHooks) {
        const res = await hook(client, matchId, game, innings, overNo, overRuns);
        if (Array.isArray(res)) scoredPredictions.push(...res);
      }
    }

    const updatedState = {
      ...state,
      runs: newRuns,
      wickets: newWickets,
      legalBalls: newLegalBalls,
      startedOver,
      strikerId: nextStrikerId,
      nonStrikerId: nextNonStrikerId,
      nextBatterIdx,
      currentBowlerId,
      lastOverBowlerId,
      bowlerBalls,
      batterStats,
      bowlerStats,
      fallOfWickets,
    };

    let finishedInningsInfo = null;
    if (inningsEnded) {
      finishedInningsInfo = {
        matchId,
        game,
        innings,
        battingTeam: state.battingTeam,
        bowlingTeam: state.bowlingTeam,
        score,
      };

      if (innings === 1) {
        const newBatTeam = state.bowlingTeam;
        const newBowlTeam = state.battingTeam;
        const newBatSquad = newBatTeam === match.team_a ? teamAPlayers : teamBPlayers;
        const newBowlSquad = (newBowlTeam === match.team_a ? teamAPlayers : teamBPlayers).filter(
          (p) => p.is_bowler
        );
        const inn2Init = buildInitialInningsState(newBatTeam, newBowlTeam, newBatSquad, newBowlSquad);
        innings = 2;
        state = {
          ...inn2Init,
          innings1Score: score,
          target: newRuns + 1,
          paused: Boolean(state.paused),
        };
      } else {
        const target = Number(state.target || 0);
        const inn1Runs = target - 1;
        let resultText;
        if (newRuns >= target) {
          resultText = `${state.battingTeam} won by ${MAX_WICKETS - newWickets} wickets`;
        } else if (newRuns === inn1Runs) {
          resultText = 'Match tied';
        } else {
          resultText = `${state.bowlingTeam} won by ${inn1Runs - newRuns} runs`;
        }
        status = 'completed';
        state = {
          ...updatedState,
          result: resultText,
        };
      }
    } else {
      state = updatedState;
    }

    await client.query(
      `UPDATE matches
       SET status = $1, game = $2, innings = $3, last_seq = $4, state = $5::jsonb
       WHERE id = $6`,
      [status, game, innings, nextSeq, JSON.stringify(state), matchId]
    );

    const playerNameMap = new Map(players.map((p) => [Number(p.id), p.name]));
    const ballEvent = serializeBallRow(insertRes.rows[0], playerNameMap);

    return {
      ballEvent,
      scoredPredictions,
      finishedInningsInfo,
    };
  });

  if (eventPayload.notFound) return { notFound: true };
  if (eventPayload.skipped) return { skipped: true };

  // Broadcast ONLY after transaction commit (Section 7)
  for (const listener of postCommitListeners) {
    try {
      listener(matchId, eventPayload);
    } catch {
      // Never let listener failure break simulator
    }
  }

  if (eventPayload.finishedInningsInfo) {
    for (const hook of inningsFinishedHooks) {
      Promise.resolve(hook(eventPayload.finishedInningsInfo)).catch(() => undefined);
    }
  }

  return eventPayload;
}

export async function setMatchPaused(matchId, paused) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT id, state FROM matches WHERE id = $1 FOR UPDATE', [
      matchId,
    ]);
    if (res.rows.length === 0) return { notFound: true };
    const state = { ...(res.rows[0].state || {}), paused: Boolean(paused) };
    await client.query('UPDATE matches SET state = $1::jsonb WHERE id = $2', [
      JSON.stringify(state),
      matchId,
    ]);
    return { ok: true, paused: Boolean(paused) };
  });
}

/**
 * Resets a match to a new game (`game + 1`, fresh innings 1),
 * while strictly keeping `last_seq` monotonically increasing (never resets `seq`!).
 */
export async function resetMatchGame(matchId) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
    if (res.rows.length === 0) return { notFound: true };

    const match = res.rows[0];
    const players = await loadPlayers(client, matchId);
    const teamAPlayers = players.filter((p) => p.team === match.team_a);
    const teamBPlayers = players.filter((p) => p.team === match.team_b);
    const nextGame = Number(match.game) + 1;
    const batFirst = nextGame % 2 === 1 ? match.team_a : match.team_b;
    const bowlFirst = batFirst === match.team_a ? match.team_b : match.team_a;
    const batSquad = batFirst === match.team_a ? teamAPlayers : teamBPlayers;
    const bowlSquad = (bowlFirst === match.team_a ? teamAPlayers : teamBPlayers).filter(
      (p) => p.is_bowler
    );

    const newState = {
      ...buildInitialInningsState(batFirst, bowlFirst, batSquad, bowlSquad),
      paused: Boolean(match.state?.paused),
    };

    await client.query(
      `UPDATE matches
       SET status = 'live', game = $1, innings = 1, state = $2::jsonb
       WHERE id = $3`,
      [nextGame, JSON.stringify(newState), matchId]
    );
    return { ok: true, game: nextGame };
  });
}

export function startSimulator(matchId = 'demo', intervalMs = SIM_INTERVAL_MS) {
  if (timer) return;
  timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      await stepDelivery(matchId);
    } catch (err) {
      console.error('[simulator] Tick error:', err.message);
    } finally {
      ticking = false;
    }
  }, intervalMs);
  timer.unref();
  console.log(`[simulator] Running for "${matchId}" every ${intervalMs}ms`);
}

export function stopSimulator() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
