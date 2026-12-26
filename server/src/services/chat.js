import { query } from '../db/pool.js';
import { AppError } from '../middleware/errors.js';
import { moderateMessage } from './moderation.js';

const DEFAULT_CHAT_LIMIT = 50;
const MAX_CHAT_LIMIT = 100;

export function formatChatRow(row) {
  return {
    id: Number(row.id),
    matchId: row.match_id,
    userId: Number(row.user_id),
    userName: row.user_name,
    userRole: row.user_role || 'fan',
    text: row.text,
    createdAt: row.created_at,
  };
}

export async function getChatMessages(matchId, limit = DEFAULT_CHAT_LIMIT) {
  const safeLimit = Math.min(Math.max(Number(limit) || DEFAULT_CHAT_LIMIT, 1), MAX_CHAT_LIMIT);
  const res = await query(
    `SELECT c.id, c.match_id, c.user_id, c.text, c.created_at,
            u.name AS user_name, u.role AS user_role
     FROM chat_messages c
     JOIN users u ON u.id = c.user_id
     WHERE c.match_id = $1
     ORDER BY c.id DESC
     LIMIT $2`,
    [matchId, safeLimit]
  );

  // Return oldest -> newest for natural chat rendering
  return res.rows.reverse().map(formatChatRow);
}

export async function postChatMessage({ matchId, user, text }) {
  const matchRes = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
  if (matchRes.rows.length === 0) {
    throw new AppError(404, 'MATCH_NOT_FOUND', `Match "${matchId}" not found.`);
  }

  const cleanText = text.trim();

  // Prevent rapid duplicate messages from the same user in the same match
  const recentRes = await query(
    `SELECT text, created_at
     FROM chat_messages
     WHERE match_id = $1 AND user_id = $2
     ORDER BY id DESC
     LIMIT 1`,
    [matchId, user.id]
  );
  if (recentRes.rows.length > 0) {
    const prev = recentRes.rows[0];
    const ageMs = Date.now() - new Date(prev.created_at).getTime();
    if (ageMs < 15_000 && prev.text.trim().toLowerCase() === cleanText.toLowerCase()) {
      throw new AppError(
        409,
        'DUPLICATE_MESSAGE',
        'Duplicate message detected. Please avoid repeating the same message.'
      );
    }
  }

  const moderation = await moderateMessage(cleanText);
  if (!moderation.allowed) {
    throw new AppError(
      422,
      'MESSAGE_MODERATION_BLOCKED',
      moderation.reason || 'Message was blocked by moderation.'
    );
  }

  const insertRes = await query(
    `INSERT INTO chat_messages (match_id, user_id, text)
     VALUES ($1, $2, $3)
     RETURNING id, match_id, user_id, text, created_at`,
    [matchId, user.id, cleanText]
  );

  const row = insertRes.rows[0];
  return formatChatRow({
    ...row,
    user_name: user.name,
    user_role: user.role,
  });
}

export async function deleteChatMessage({ matchId, messageId }) {
  const res = await query(
    'DELETE FROM chat_messages WHERE match_id = $1 AND id = $2 RETURNING id',
    [matchId, messageId]
  );
  if (res.rows.length === 0) {
    throw new AppError(404, 'MESSAGE_NOT_FOUND', 'Chat message not found.');
  }
  return { id: Number(res.rows[0].id) };
}
