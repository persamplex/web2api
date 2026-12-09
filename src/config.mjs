import { randomBytes, scryptSync, createHmac, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

export function webURL(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP(S) URL without credentials');
  }
  return url;
}

function integer(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid configuration for ' + name);
  return value;
}

export function configuration() {
  const password = process.env.ADMIN_PASSWORD;
  if (!password?.trim()) throw new Error('ADMIN_PASSWORD is required');
  const publicURL = process.env.PUBLIC_BASE_URL ? webURL(process.env.PUBLIC_BASE_URL) : null;
  if (publicURL && (publicURL.pathname !== '/' || publicURL.search || publicURL.hash)) throw new Error('PUBLIC_BASE_URL must be an origin');
  const logLevel = process.env.LOG_LEVEL || 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) throw new Error('LOG_LEVEL must be debug, info, warn, or error');
  const dir = resolve(process.env.DATA_DIR ?? './data');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'secret.key');
  let root;
  if (process.env.DATA_ENCRYPTION_KEY) {
    root = Buffer.from(process.env.DATA_ENCRYPTION_KEY, 'base64');
  } else {
    try { writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    root = readFileSync(path);
  }
  if (root.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must decode to 32 bytes');
  const derive = (label, key = root) => createHmac('sha256', key).update(label).digest();
  const apiSecret = derive('web2api-api-keys');
  const encryption = derive('web2api-browser-storage');
  const sessionSecret = derive('web2api-session', process.env.SESSION_SECRET || root);
  const adminHash = scryptSync(password, sessionSecret, 32);
  return {
    dir, publicURL, apiSecret, logLevel,
    logRetention: integer('LOG_RETENTION_DAYS', 14, 1, 90),
    metricsRetention: integer('METRICS_RETENTION_DAYS', 30, 1, 90),
    host: process.env.HOST ?? '0.0.0.0',
    port: integer('PORT', 8080, 0, 65535),
    timeout: integer('REQUEST_TIMEOUT_MS', 45000, 1000, 180000),
    navigation: integer('NAVIGATION_TIMEOUT_MS', 15000, 1000, 60000),
    concurrent: integer('MAX_CONCURRENT_REQUESTS', 2, 1, 16),
    maxContexts: integer('MAX_BROWSER_CONTEXTS', 4, 2, 32),
    queue: integer('MAX_QUEUE_SIZE', 32, 1, 1000),
    retention: integer('RESPONSE_RETENTION_DAYS', 30, 1, 365),
    privateOrigins: new Set((process.env.PRIVATE_BROWSER_ORIGINS ?? '').split(',').filter(Boolean).map(value => webURL(value.trim()).origin)),
    checkPassword: value => typeof value === 'string' && value.length <= 2048 &&
      timingSafeEqual(adminHash, scryptSync(value, sessionSecret, 32)),
    seal(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryption, iv);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
    },
    unseal(value) {
      const data = Buffer.from(value, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', encryption, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]));
    }
  };
}
