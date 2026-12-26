import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/requireRole.js';
import { validate } from '../middleware/validate.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { AppError } from '../middleware/errors.js';
import { MAX_CHAT_LENGTH } from '../services/moderation.js';
import { deleteChatMessage, getChatMessages, postChatMessage } from '../services/chat.js';

const router = Router();

const chatPostSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty.')
    .max(MAX_CHAT_LENGTH, `Message must be ${MAX_CHAT_LENGTH} characters or fewer.`),
});

const chatRateLimiter = createRateLimiter({
  windowMs: 10_000,
  max: 5,
  code: 'CHAT_RATE_LIMITED',
  message: 'You are sending messages too fast. Please wait a few seconds.',
});

// GET /api/matches/:id/chat?limit=50 (public)
router.get('/:id/chat', async (req, res, next) => {
  try {
    const matchRes = await query('SELECT id FROM matches WHERE id = $1', [req.params.id]);
    if (matchRes.rows.length === 0) {
      return next(new AppError(404, 'MATCH_NOT_FOUND', `Match "${req.params.id}" not found.`));
    }

    const limitParam = req.query.limit !== undefined ? Number(req.query.limit) : 50;
    if (!Number.isInteger(limitParam) || limitParam < 1 || limitParam > 100) {
      return next(
        new AppError(400, 'VALIDATION_ERROR', 'Query parameter "limit" must be an integer between 1 and 100.')
      );
    }

    const messages = await getChatMessages(req.params.id, limitParam);
    return res.json({ messages });
  } catch (err) {
    return next(err);
  }
});

// POST /api/matches/:id/chat (auth + rate limit + moderation)
router.post(
  '/:id/chat',
  requireAuth,
  chatRateLimiter,
  validate(chatPostSchema),
  async (req, res, next) => {
    try {
      const { text } = req.validated.body;
      const message = await postChatMessage({
        matchId: req.params.id,
        user: req.user,
        text,
      });

      const wsHub = req.app.get('wsHub');
      if (wsHub) {
        wsHub.broadcast(req.params.id, { type: 'chat', message });
      }

      return res.status(201).json({ message });
    } catch (err) {
      return next(err);
    }
  }
);

// DELETE /api/matches/:id/chat/:msgId (admin moderation)
router.delete(
  '/:id/chat/:msgId',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const messageId = Number(req.params.msgId);
      if (!Number.isInteger(messageId) || messageId <= 0) {
        return next(new AppError(400, 'VALIDATION_ERROR', 'Invalid message id.'));
      }

      const deleted = await deleteChatMessage({
        matchId: req.params.id,
        messageId,
      });

      const wsHub = req.app.get('wsHub');
      if (wsHub) {
        wsHub.broadcast(req.params.id, { type: 'chat_deleted', messageId: deleted.id });
      }

      return res.json({ ok: true, id: deleted.id });
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
