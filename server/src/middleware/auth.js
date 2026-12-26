import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import { AppError } from './errors.js';

function extractBearer(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export function signAuthToken(user) {
  return jwt.sign(
    { sub: String(user.id), email: user.email, role: user.role },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn }
  );
}

export async function requireAuth(req, _res, next) {
  const token = extractBearer(req);
  if (!token) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Authentication token required.'));
  }

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token.'));
  }

  try {
    const userId = Number(payload.sub);
    if (!Number.isInteger(userId) || userId <= 0) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Invalid token subject.'));
    }

    const res = await query(
      'SELECT id, email, name, role, created_at FROM users WHERE id = $1',
      [userId]
    );
    if (res.rows.length === 0) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Account no longer exists.'));
    }

    const row = res.rows[0];
    req.user = {
      id: Number(row.id),
      email: row.email,
      name: row.name,
      role: row.role,
    };
    return next();
  } catch (err) {
    return next(err);
  }
}
