import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/errors.js';

const router = Router();

const subscribeSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  endpoint: z.string().trim().min(1).max(500),
  keys: z.record(z.string()).optional().default({}),
});

const unsubscribeSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  endpoint: z.string().trim().min(1).max(500).optional(),
});

// POST /api/notifications/subscribe (authenticated)
router.post('/subscribe', requireAuth, validate(subscribeSchema), async (req, res, next) => {
  try {
    const { matchId, endpoint, keys } = req.validated.body;
    const matchRes = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
    if (matchRes.rows.length === 0) {
      return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${matchId}" not found.`));
    }

    const resInsert = await query(
      `INSERT INTO push_subscriptions (user_id, match_id, endpoint, keys)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (user_id, match_id, endpoint)
       DO UPDATE SET keys = EXCLUDED.keys
       RETURNING id, match_id, endpoint, created_at`,
      [req.user.id, matchId, endpoint, JSON.stringify(keys)]
    );

    return res.status(201).json({ subscription: resInsert.rows[0] });
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/notifications/subscribe (authenticated)
router.delete('/subscribe', requireAuth, validate(unsubscribeSchema), async (req, res, next) => {
  try {
    const { matchId, endpoint } = req.validated.body;
    if (endpoint) {
      await query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND match_id = $2 AND endpoint = $3',
        [req.user.id, matchId, endpoint]
      );
    } else {
      await query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND match_id = $2',
        [req.user.id, matchId]
      );
    }
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

// GET /api/notifications/status?matchId=demo (authenticated)
router.get('/status', requireAuth, async (req, res, next) => {
  try {
    const matchId = String(req.query.matchId || 'demo');
    const result = await query(
      'SELECT id, endpoint, created_at FROM push_subscriptions WHERE user_id = $1 AND match_id = $2',
      [req.user.id, matchId]
    );
    return res.json({ subscribed: result.rows.length > 0, count: result.rows.length });
  } catch (err) {
    return next(err);
  }
});

export default router;
