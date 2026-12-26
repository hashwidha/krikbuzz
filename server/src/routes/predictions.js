import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/errors.js';
import { createPrediction, formatPredictionRow, getLeaderboard } from '../services/predictions.js';

const router = Router();

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

// POST /api/matches/:id/predictions
router.post(
  '/:id/predictions',
  requireAuth,
  validate(predictionSchema),
  async (req, res, next) => {
    try {
      const { innings, over, bucket } = req.validated.body;
      const prediction = await createPrediction({
        matchId: req.params.id,
        userId: req.user.id,
        innings,
        over,
        bucket,
      });
      return res.status(201).json({ prediction });
    } catch (err) {
      if (err?.code === '23505') {
        return next(
          new AppError(409, 'DUPLICATE_PREDICTION', 'You already predicted this over.')
        );
      }
      return next(err);
    }
  }
);

// GET /api/matches/:id/predictions/me (authenticated user's picks for this match)
router.get('/:id/predictions/me', requireAuth, async (req, res, next) => {
  try {
    const matchRes = await query('SELECT id FROM matches WHERE id = $1', [req.params.id]);
    if (matchRes.rows.length === 0) {
      return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${req.params.id}" not found.`));
    }
    const result = await query(
      `SELECT * FROM predictions
       WHERE match_id = $1 AND user_id = $2
       ORDER BY id DESC
       LIMIT 30`,
      [req.params.id, req.user.id]
    );
    return res.json({ predictions: result.rows.map(formatPredictionRow) });
  } catch (err) {
    return next(err);
  }
});

// GET /api/matches/:id/leaderboard
router.get('/:id/leaderboard', async (req, res, next) => {
  try {
    const matchRes = await query('SELECT id FROM matches WHERE id = $1', [req.params.id]);
    if (matchRes.rows.length === 0) {
      return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${req.params.id}" not found.`));
    }
    const leaderboard = await getLeaderboard(req.params.id);
    return res.json({ leaderboard });
  } catch (err) {
    return next(err);
  }
});

export default router;
