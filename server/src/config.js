import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(rootDir, '.env'));

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

export const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv,
  isProduction,
  databaseUrl: process.env.DATABASE_URL || '',
  jwtSecret:
    process.env.JWT_SECRET ||
    (isProduction ? '' : 'dev-only-jwt-secret-change-me-in-production'),
  jwtExpiresIn: '24h',
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || (isProduction ? '' : 'admin12345'),
  adminName: process.env.ADMIN_NAME || 'Match Admin',
  llmProvider: (process.env.LLM_PROVIDER || 'gemini').toLowerCase(),
  llmModel: process.env.LLM_MODEL || '',
  llmApiKey: process.env.LLM_API_KEY || '',
  redisUrl: process.env.REDIS_URL || '',
  rootDir,
};

/**
 * Validates required environment variables in production so the server
 * never boots with insecure defaults or missing database configuration.
 */
export function validateProductionEnv(envConfig = config) {
  if (!envConfig.isProduction) return;
  const errors = [];
  if (!envConfig.databaseUrl) {
    errors.push('DATABASE_URL is required in production.');
  }
  if (!envConfig.jwtSecret || envConfig.jwtSecret.length < 16) {
    errors.push('JWT_SECRET must be set (at least 16 characters) in production.');
  }
  if (!envConfig.adminPassword || envConfig.adminPassword.length < 8) {
    errors.push('ADMIN_PASSWORD must be set (at least 8 characters) in production.');
  }
  if (errors.length > 0) {
    throw new Error(`Invalid production environment:\n- ${errors.join('\n- ')}`);
  }
}
