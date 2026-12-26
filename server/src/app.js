import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import healthRouter from './routes/health.js';
import authRouter from './routes/auth.js';
import matchesRouter from './routes/matches.js';
import predictionsRouter from './routes/predictions.js';
import simulateRouter from './routes/simulate.js';
import chatRouter from './routes/chat.js';
import askRouter from './routes/ask.js';
import notificationsRouter from './routes/notifications.js';
import { registerPredictionScoring } from './services/predictions.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';

export function createApp() {
  registerPredictionScoring();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  const authRateLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    code: 'AUTH_RATE_LIMITED',
    message: 'Too many authentication attempts. Please try again shortly.',
  });

  app.use('/api/health', healthRouter);
  app.use('/api/auth', authRateLimiter, authRouter);
  app.use('/api/matches', matchesRouter);
  app.use('/api/matches', predictionsRouter);
  app.use('/api/matches', simulateRouter);
  app.use('/api/matches', chatRouter);
  app.use('/api/matches', askRouter);
  app.use('/api/notifications', notificationsRouter);

  // Unknown API routes return structured JSON 404
  app.use('/api', notFoundHandler);

  // Serve built React client in production
  const clientDist = path.join(config.rootDir, 'client/dist');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
      return res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
