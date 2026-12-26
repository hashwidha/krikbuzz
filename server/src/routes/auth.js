import { Router } from 'express';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { BCRYPT_ROUNDS } from '../db/seed.js';
import { validate } from '../middleware/validate.js';
import { requireAuth, signAuthToken } from '../middleware/auth.js';
import { AppError } from '../middleware/errors.js';

const router = Router();

// Note: any `role` field sent in the request body is intentionally stripped & ignored.
const signupSchema = z.object({
  email: z.string().trim().email('Valid email is required.').transform((v) => v.toLowerCase()),
  password: z.string().min(6, 'Password must be at least 6 characters.').max(128),
  name: z.string().trim().min(1, 'Name is required.').max(80),
});

const loginSchema = z.object({
  email: z.string().trim().email('Valid email is required.').transform((v) => v.toLowerCase()),
  password: z.string().min(1, 'Password is required.').max(128),
});

function formatUser(row) {
  return {
    id: Number(row.id),
    email: row.email,
    name: row.name,
    role: row.role,
  };
}

router.post('/signup', validate(signupSchema), async (req, res, next) => {
  try {
    const { email, password, name } = req.validated.body;

    const existing = await query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      return next(new AppError(409, 'DUPLICATE_EMAIL', 'An account with this email already exists.'));
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    // Role is hardcoded to 'fan' server-side regardless of request payload
    const insertRes = await query(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES ($1, $2, $3, 'fan')
       RETURNING id, email, name, role`,
      [email, name, passwordHash]
    );

    const user = formatUser(insertRes.rows[0]);
    const token = signAuthToken(user);
    return res.status(201).json({ token, user });
  } catch (err) {
    if (err?.code === '23505') {
      return next(new AppError(409, 'DUPLICATE_EMAIL', 'An account with this email already exists.'));
    }
    return next(err);
  }
});

router.post('/login', validate(loginSchema), async (req, res, next) => {
  try {
    const { email, password } = req.validated.body;

    const result = await query(
      'SELECT id, email, name, password_hash, role FROM users WHERE email = $1',
      [email]
    );
    if (result.rows.length === 0) {
      return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.'));
    }

    const row = result.rows[0];
    const match = await bcrypt.compare(password, row.password_hash);
    if (!match) {
      return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.'));
    }

    const user = formatUser(row);
    const token = signAuthToken(user);
    return res.status(200).json({ token, user });
  } catch (err) {
    return next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

export default router;
