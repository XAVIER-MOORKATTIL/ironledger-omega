import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import path from 'path';
import { fileURLToPath } from 'url';
import { log } from './logger.js';
import { closePgPool, pingPg } from './db/pg.js';
import { closeMongoClient, getLedgerEventsCollection, isMongoConfigured, pingMongo } from './db/mongo.js';
import { startOutboxScheduler, stopOutboxScheduler } from './services/outboxDispatcher.js';
import { pingWorker } from './services/pyWorker.js';
import authRouter from './routes/auth.js';
import periodsRouter from './routes/periods.js';
import accountsRouter from './routes/accounts.js';
import journalsRouter from './routes/journals.js';
import trialBalanceRouter from './routes/trialBalance.js';
import auditRouter from './routes/audit.js';
import outboxRouter from './routes/outbox.js';
import intakeRouter from './routes/intake.js';
import forensicsRouter from './routes/forensics.js';
import analyticsRouter from './routes/analytics.js';
import passkeyRouter from './routes/passkey.js';
import sseRouter from './routes/sse.js';
import webhooksRouter from './routes/webhooks.js';

type DepStatus = { ok: boolean; reason?: string };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT) || 10000;

const cspDirectives = {
  "default-src": ["'self'"],
  "script-src": ["'self'"],
  "script-src-attr": ["'none'"],
  "style-src": ["'self'"],
  "img-src": ["'self'", "data:"],
  "font-src": ["'self'"],
  "connect-src": ["'self'"],
  "form-action": ["'self'"],
  "object-src": ["'none'"],
  "frame-ancestors": ["'none'"],
  "base-uri": ["'self'"],
  ...(process.env.NODE_ENV === 'production' ? { "upgrade-insecure-requests": [] } : {})
};

app.use(helmet({
  contentSecurityPolicy: { useDefaults: false, directives: cspDirectives },
  crossOriginEmbedderPolicy: { policy: 'require-corp' },
  frameguard: { action: 'deny' }
}));

// Mount intake before global 100kb parser so authenticated uploads can use 2mb JSON limit.
app.use('/api/intake', intakeRouter);

app.use(express.json({ limit: '100kb' }));
app.use('/api/auth', authRouter);
app.use('/api/periods', periodsRouter);
app.use('/api/accounts', accountsRouter);
app.use('/api/journals', journalsRouter);
app.use('/api/trial-balance', trialBalanceRouter);
app.use('/api/audit', auditRouter);
app.use('/api/outbox', outboxRouter);
app.use('/api/forensics', forensicsRouter);
app.use('/api/analytics', analyticsRouter);
app.use('/api/auth/passkey', passkeyRouter);
app.use('/api/webhooks', webhooksRouter);
app.use('/api/events', sseRouter);

app.get('/healthz', (req, res) => {
  res.json({ ok: true, uptime_s: process.uptime(), mem_rss_mb: process.memoryUsage().rss / 1024 / 1024 });
});

let shuttingDown = false;
let readyzInFlight: Promise<DepStatus> | null = null;
let readyzCache: { time: number; ok: DepStatus } | null = null;

app.get('/readyz', async (req, res) => {
  if (shuttingDown) {
    res.status(503).json({
      postgres: { ok: false, reason: 'shutting_down' },
      mongo: { ok: false, reason: 'shutting_down' },
      worker: { ok: false, reason: 'shutting_down' },
    });
    return;
  }
  const checks: { postgres: DepStatus; mongo: DepStatus; worker: DepStatus } = { postgres: { ok: false }, mongo: { ok: false }, worker: { ok: false } };

  if (process.env.DATABASE_URL) {
    try { await pingPg(); checks.postgres.ok = true; }
    catch { checks.postgres = { ok: false, reason: 'unreachable' }; }
  } else checks.postgres = { ok: false, reason: 'unset' };

  if (isMongoConfigured()) {
    try { await pingMongo(); checks.mongo.ok = true; }
    catch { checks.mongo = { ok: false, reason: 'unreachable' }; }
  } else checks.mongo = { ok: false, reason: 'unset' };

  const checkWorker = async (): Promise<DepStatus> => {
    if (readyzCache && Date.now() - readyzCache.time < 5000) return readyzCache.ok;
    if (readyzInFlight) return readyzInFlight;
    readyzInFlight = pingWorker().finally(() => {
      readyzInFlight = null;
    });
    const ok = await readyzInFlight;
    readyzCache = { time: Date.now(), ok };
    return ok;
  };

  checks.worker = await checkWorker();

  const ok = checks.postgres.ok && checks.mongo.ok && checks.worker.ok;
  res.status(ok ? 200 : 503).json(checks);
});

app.use(express.static(path.join(__dirname, '../../web/dist')));
app.use('/api', (req, res) => res.status(404).json({ error: "not_found" }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../../web/dist/index.html')));

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  void next;
  if (err && typeof err === 'object' && 'type' in err) {
    const type = (err as { type?: unknown }).type;
    if (type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid_json' });
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json({ error: 'payload_too_large' });
      return;
    }
  }
  log('error', 'unhandled_http_error');
  res.status(500).json({ error: 'internal_error' });
});

const server = app.listen(port, '0.0.0.0', () => {
  log('info', `Server running on port ${port}`);
  startOutboxScheduler(); if (isMongoConfigured()) { void getLedgerEventsCollection().catch((err) => { const e = err && typeof err === 'object' ? (err as { name?: unknown; code?: unknown; codeName?: unknown; message?: unknown }) : null; log('error', 'mongo_init_deferred', { name: typeof e?.name === 'string' ? e.name : 'unknown', code: e?.code !== undefined ? String(e.code) : undefined, codeName: typeof e?.codeName === 'string' ? e.codeName : undefined, msg: typeof e?.message === 'string' ? e.message.replace(/\S+:\/\/\S+/gi, '[REDACTED]').slice(0, 200) : undefined }); }); }
});

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;

  log('info', 'Shutting down...');
  const forceTimer = setTimeout(() => process.exit(1), 10000);
  forceTimer.unref();

  const closePromise = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections?.();
  await closePromise;
  await stopOutboxScheduler();
  await closePgPool();
  await closeMongoClient();

  clearTimeout(forceTimer);
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);