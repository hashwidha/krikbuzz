import { AppError } from './errors.js';

/**
 * Lightweight in-memory sliding-window rate limiter (no external dependency needed).
 * Returns Express middleware keyed by user id (if authenticated) or IP address.
 */
export function createRateLimiter({
  windowMs = 10_000,
  max = 5,
  code = 'RATE_LIMITED',
  message = 'Too many requests. Please slow down.',
  keyFn = null,
} = {}) {
  const buckets = new Map();

  // Periodic cleanup to avoid unbounded memory growth
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((t) => now - t < windowMs);
      if (fresh.length === 0) buckets.delete(key);
      else buckets.set(key, fresh);
    }
  }, Math.max(windowMs, 30_000));
  cleanup.unref();

  return (req, res, next) => {
    const key = keyFn
      ? keyFn(req)
      : req.user?.id
        ? `user:${req.user.id}`
        : `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;

    const now = Date.now();
    const history = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    if (history.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - history[0])) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return next(new AppError(429, code, message));
    }

    history.push(now);
    buckets.set(key, history);
    return next();
  };
}
