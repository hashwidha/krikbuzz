import { Router } from 'express';
import { query } from '../db/pool.js';
import { AppError } from '../middleware/errors.js';
import { computeOpenPrediction, makeScore, serializeBallRow } from '../services/scoring.js';

const router = Router();

function formatMatchScore(row) {
  const s = row.state || {};
  return makeScore(Number(s.runs || 0), Number(s.wickets || 0), Number(s.legalBalls || 0));
}

function formatCurrentBatters(state) {
  const stats = state.batterStats || {};
  const list = [];
  if (state.strikerId) {
    const b = stats[String(state.strikerId)] || { id: state.strikerId, name: null, runs: 0, balls: 0, fours: 0, sixes: 0 };
    list.push({ ...b, onStrike: true });
  }
  if (state.nonStrikerId) {
    const b = stats[String(state.nonStrikerId)] || { id: state.nonStrikerId, name: null, runs: 0, balls: 0, fours: 0, sixes: 0 };
    list.push({ ...b, onStrike: false });
  }
  return list;
}

function formatCurrentBowler(state) {
  const stats = state.bowlerStats || {};
  const id = state.currentBowlerId || state.lastOverBowlerId;
  if (!id) return null;
  const bw = stats[String(id)];
  if (!bw) return { id: Number(id), name: null, legalBalls: 0, runs: 0, wickets: 0 };
  return bw;
}

// GET /api/matches
router.get('/', async (_req, res, next) => {
  try {
    const result = await query('SELECT * FROM matches ORDER BY id ASC');
    const matches = result.rows.map((row) => ({
      id: row.id,
      teams: { a: row.team_a, b: row.team_b },
      status: row.status,
      score: formatMatchScore(row),
      lastSeq: Number(row.last_seq),
      openPrediction: computeOpenPrediction(row),
    }));
    return res.json({ matches });
  } catch (err) {
    return next(err);
  }
});

// GET /api/matches/:id
router.get('/:id', async (req, res, next) => {
  try {
    const result = await query('SELECT * FROM matches WHERE id = $1', [req.params.id]);
    if (result.rows.length === 0) {
      return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${req.params.id}" not found.`));
    }

    const row = result.rows[0];
    const state = row.state || {};

    // Ensure batter/bowler names are always populated even before the very first ball
    const playersRes = await query(
      'SELECT id, name FROM players WHERE match_id = $1',
      [row.id]
    );
    const nameMap = new Map(playersRes.rows.map((p) => [Number(p.id), p.name]));

    const batters = formatCurrentBatters(state).map((b) => ({
      ...b,
      name: b.name || nameMap.get(Number(b.id)) || null,
    }));

    const rawBowler = formatCurrentBowler(state);
    const bowler = rawBowler
      ? { ...rawBowler, name: rawBowler.name || nameMap.get(Number(rawBowler.id)) || null }
      : null;

    const currentWickets = Number(state.wickets || 0);
    let fallOfWickets = Array.isArray(state.fallOfWickets) ? state.fallOfWickets : null;
    if (!fallOfWickets || fallOfWickets.length < currentWickets) {
      const fowRes = await query(
        `SELECT b.seq, b.score, b.wicket_type,
                COALESCE(po.name, bp.name, 'Batter') AS batter_name,
                COALESCE(bwp.name, 'Bowler') AS bowler_name
         FROM balls b
         LEFT JOIN players po ON po.id = b.player_out_id
         LEFT JOIN players bp ON bp.id = b.batter_id
         LEFT JOIN players bwp ON bwp.id = b.bowler_id
         WHERE b.match_id = $1 AND b.game = $2 AND b.innings = $3 AND b.wicket_type IS NOT NULL
         ORDER BY b.seq ASC`,
        [row.id, Number(row.game), Number(row.innings)]
      );
      fallOfWickets = fowRes.rows.map((r, idx) => ({
        wicketNo: idx + 1,
        score: Number(r.score?.runs ?? 0),
        overs: r.score?.overs ?? '0.0',
        batter: r.batter_name,
        wicketType: r.wicket_type,
        bowler: r.bowler_name,
      }));
    }

    return res.json({
      match: {
        id: row.id,
        teams: { a: row.team_a, b: row.team_b },
        battingTeam: state.battingTeam || row.team_a,
        bowlingTeam: state.bowlingTeam || row.team_b,
        status: row.status,
        game: Number(row.game),
        innings: Number(row.innings),
        lastSeq: Number(row.last_seq),
        score: formatMatchScore(row),
        batters,
        bowler,
        fallOfWickets,
        openPrediction: computeOpenPrediction(row),
        target: state.target ?? null,
        innings1Score: state.innings1Score ?? null,
        result: state.result ?? null,
        paused: Boolean(state.paused),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/matches/:id/balls?since=<seq>
router.get('/:id/balls', async (req, res, next) => {
  try {
    const matchRes = await query('SELECT id FROM matches WHERE id = $1', [req.params.id]);
    if (matchRes.rows.length === 0) {
      return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${req.params.id}" not found.`));
    }

    const sinceRaw = req.query.since !== undefined ? Number(req.query.since) : 0;
    if (!Number.isInteger(sinceRaw) || sinceRaw < 0) {
      return next(
        new AppError(400, 'VALIDATION_ERROR', 'Query parameter "since" must be a non-negative integer.')
      );
    }

    const result = await query(
      `SELECT b.*,
              bp.name AS batter_name,
              bwp.name AS bowler_name
       FROM balls b
       LEFT JOIN players bp ON bp.id = b.batter_id
       LEFT JOIN players bwp ON bwp.id = b.bowler_id
       WHERE b.match_id = $1 AND b.seq > $2
       ORDER BY b.seq ASC`,
      [req.params.id, sinceRaw]
    );

    const balls = result.rows.map((r) => serializeBallRow(r));
    return res.json({ balls });
  } catch (err) {
    return next(err);
  }
});

export default router;
