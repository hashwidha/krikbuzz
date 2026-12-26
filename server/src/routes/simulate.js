import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/requireRole.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/errors.js';
import { resetMatchGame, setMatchPaused, stepDelivery } from '../sim/simulator.js';

const router = Router();

const simulateSchema = z
  .object({
    action: z.enum(['step', 'pause', 'resume', 'reset']).default('step'),
  })
  .default({ action: 'step' });

// POST /api/matches/:id/simulate (admin only)
router.post(
  '/:id/simulate',
  requireAuth,
  requireRole('admin'),
  validate(simulateSchema),
  async (req, res, next) => {
    try {
      const matchId = req.params.id;
      const { action } = req.validated.body;

      let result;
      if (action === 'step') {
        result = await stepDelivery(matchId, { ignorePaused: true });
      } else if (action === 'pause') {
        result = await setMatchPaused(matchId, true);
      } else if (action === 'resume') {
        result = await setMatchPaused(matchId, false);
      } else {
        result = await resetMatchGame(matchId);
      }

      if (result?.notFound) {
        return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${matchId}" not found.`));
      }

      return res.status(200).json({ ok: true });
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
