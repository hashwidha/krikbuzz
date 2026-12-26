import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../middleware/errors.js';
import { BUCKETS, MAX_OVERS, bucketForRuns } from './scoring.js';
import { onOverFinished } from '../sim/simulator.js';

export function computePredictionPoints(predictedBucket, actualRuns) {
  const actualBucket = bucketForRuns(actualRuns);
  const predIdx = BUCKETS.indexOf(predictedBucket);
  const actualIdx = BUCKETS.indexOf(actualBucket);
  if (predIdx === -1 || actualIdx === -1) return 0;
  const diff = Math.abs(predIdx - actualIdx);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export function formatPredictionRow(row) {
  return {
    id: Number(row.id),
    matchId: row.match_id,
    userId: Number(row.user_id),
    game: Number(row.game),
    innings: Number(row.innings),
    over: Number(row.over_no),
    bucket: row.bucket,
    points: row.points === null || row.points === undefined ? null : Number(row.points),
    createdAt: row.created_at,
  };
}

/**
 * Inserts a prediction while locking the same `matches` row as the simulator
 * so a late pick cannot slip through after an over's first delivery.
 */
export async function createPrediction({ matchId, userId, innings, over, bucket }) {
  return withTransaction(async (client) => {
    const matchRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [
      matchId,
    ]);
    if (matchRes.rows.length === 0) {
      throw new AppError(404, 'MATCH_NOT_FOUND', `Match "${matchId}" not found.`);
    }

    const match = matchRes.rows[0];
    if (match.status !== 'live') {
      throw new AppError(409, 'PREDICTION_LOCKED', 'Match is not live — predictions are locked.');
    }

    const currentGame = Number(match.game);
    const currentInnings = Number(match.innings);
    const startedOver = Number(match.state?.startedOver || 0);

    if (over < 1 || over > MAX_OVERS) {
      throw new AppError(400, 'VALIDATION_ERROR', `over must be between 1 and ${MAX_OVERS}.`);
    }

    if (innings < currentInnings || (innings === currentInnings && over <= startedOver)) {
      throw new AppError(
        409,
        'PREDICTION_LOCKED',
        `Innings ${innings}, Over ${over} has already started — predictions are locked.`
      );
    }

    const dupRes = await client.query(
      `SELECT id FROM predictions
       WHERE match_id = $1 AND user_id = $2 AND game = $3 AND innings = $4 AND over_no = $5`,
      [matchId, userId, currentGame, innings, over]
    );
    if (dupRes.rows.length > 0) {
      throw new AppError(
        409,
        'DUPLICATE_PREDICTION',
        `You already predicted Innings ${innings}, Over ${over}.`
      );
    }

    const insertRes = await client.query(
      `INSERT INTO predictions (match_id, user_id, game, innings, over_no, bucket, points)
       VALUES ($1, $2, $3, $4, $5, $6, NULL)
       RETURNING *`,
      [matchId, userId, currentGame, innings, over, bucket]
    );

    return formatPredictionRow(insertRes.rows[0]);
  });
}

/**
 * Scores all pending predictions for `(matchId, game, innings, overNo)`.
 * Runs inside the simulator's delivery transaction.
 */
export async function scoreOverPredictions(client, matchId, game, innings, overNo, overRuns) {
  const pendingRes = await client.query(
    `SELECT id, user_id, bucket
     FROM predictions
     WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4 AND points IS NULL`,
    [matchId, game, innings, overNo]
  );

  if (pendingRes.rows.length === 0) return [];

  const scored = [];
  for (const row of pendingRes.rows) {
    const pts = computePredictionPoints(row.bucket, overRuns);
    await client.query('UPDATE predictions SET points = $1 WHERE id = $2', [pts, row.id]);
    scored.push({
      id: Number(row.id),
      userId: Number(row.user_id),
      innings,
      over: overNo,
      bucket: row.bucket,
      actualRuns: overRuns,
      actualBucket: bucketForRuns(overRuns),
      points: pts,
    });
  }

  return scored;
}

/**
 * All-time leaderboard across games for a match (assumption documented in README).
 */
export async function getLeaderboard(matchId) {
  const res = await query(
    `SELECT u.id AS user_id,
            u.name AS name,
            COALESCE(SUM(p.points), 0)::int AS points
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1 AND p.points IS NOT NULL
     GROUP BY u.id, u.name
     ORDER BY points DESC, u.name ASC
     LIMIT 100`,
    [matchId]
  );

  return res.rows.map((row, idx) => ({
    rank: idx + 1,
    userId: Number(row.user_id),
    name: row.name,
    points: Number(row.points),
  }));
}

let scoringRegistered = false;
export function registerPredictionScoring() {
  if (scoringRegistered) return;
  scoringRegistered = true;
  onOverFinished(scoreOverPredictions);
}
