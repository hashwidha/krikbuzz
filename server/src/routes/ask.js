import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { AppError } from '../middleware/errors.js';
import { askMatch } from '../services/ask.js';
import { getInningsSummaries } from '../services/summaries.js';

const router = Router();

const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(2, 'Please enter a question (at least 2 characters).')
    .max(240, 'Question must be 240 characters or fewer.'),
});

const askRateLimiter = createRateLimiter({
  windowMs: 15_000,
  max: 6,
  code: 'ASK_RATE_LIMITED',
  message: 'Too many questions in a short window. Please wait a few seconds.',
});

// POST /api/matches/:id/ask (auth required per README assumption #2)
router.post(
  '/:id/ask',
  requireAuth,
  askRateLimiter,
  validate(askSchema),
  async (req, res, next) => {
    try {
      const { question } = req.validated.body;
      const result = await askMatch(req.params.id, question);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/matches/:id/summaries (public)
router.get('/:id/summaries', async (req, res, next) => {
  try {
    const matchRes = await query('SELECT id FROM matches WHERE id = $1', [req.params.id]);
    if (matchRes.rows.length === 0) {
      return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${req.params.id}" not found.`));
    }
    const summaries = await getInningsSummaries(req.params.id);
    return res.json({ summaries });
  } catch (err) {
    return next(err);
  }
});

export default router;
