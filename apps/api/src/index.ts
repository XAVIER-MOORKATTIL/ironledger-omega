import express from 'express';
import helmet from 'helmet';
import { Pool } from 'pg';
import { MongoClient } from 'mongodb';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { log } from './logger.js';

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
  contentSecurityPolicy: { useDefaults: false, directives: cspDirectives }
}));

const pgPool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000, query_timeout: 3000 }) : null;
pgPool?.on('error', () => log('error', 'pg_pool_idle_error'));

const mongoClient = process.env.MONGODB_URI ? new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 3000 }) : null;

app.get('/healthz', (req, res) => {
  res.json({ ok: true, uptime_s: process.uptime(), mem_rss_mb: process.memoryUsage().rss / 1024 / 1024 });
});

let readyzInFlight: Promise<DepStatus> | null = null;
let readyzCache: { time: number; ok: DepStatus } | null = null;

app.get('/readyz', async (req, res) => {
  const checks: { postgres: DepStatus; mongo: DepStatus; worker: DepStatus } = { postgres: { ok: false }, mongo: { ok: false }, worker: { ok: false } };
  
  if (pgPool) {
    try { await pgPool.query('SELECT 1'); checks.postgres.ok = true; } 
    catch (e) { checks.postgres = { ok: false, reason: 'unreachable' }; }
  } else checks.postgres = { ok: false, reason: 'unset' };

  if (mongoClient) {
    try { await mongoClient.db(process.env.MONGODB_DB_NAME || "ironledger").command({ ping: 1 }); checks.mongo.ok = true; }
    catch (e) { checks.mongo = { ok: false, reason: 'unreachable' }; }
  } else checks.mongo = { ok: false, reason: 'unset' };

  const checkWorker = async (): Promise<DepStatus> => {
    if (readyzCache && Date.now() - readyzCache.time < 5000) return readyzCache.ok;
    if (readyzInFlight) return readyzInFlight;

    readyzInFlight = (async () => {
      try {
        const binConfig = process.env.PYTHON_BIN ? [process.env.PYTHON_BIN] : (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']);
        
        const spawnWorker = (bin: string): Promise<DepStatus> => {
          return new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              worker.kill();
              resolve({ ok: false, reason: 'timeout' });
            }, 3000);

            const worker = spawn(bin, ['-m', 'ironledger_worker', '--mode', 'ping'], {
              stdio: ['ignore', 'pipe', 'pipe'],
              env: { ...process.env, PYTHONPATH: [process.env.PYTHONPATH, path.resolve(__dirname, '../../../services/py-worker')].filter(Boolean).join(path.delimiter) }
            });

            let out = '';
            worker.stdout.on('data', d => out += d);
            worker.on('error', (err: any) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve({ ok: false, reason: err.code === 'ENOENT' ? 'spawn_error_enoent' : 'spawn_error' });
            });
            worker.on('close', code => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (code !== 0) return resolve({ ok: false, reason: 'bad_exit' });
              try {
                const parsed = JSON.parse(out);
                if (parsed.ok === true) resolve({ ok: true });
                else resolve({ ok: false, reason: 'invalid_payload' });
              } catch { resolve({ ok: false, reason: 'bad_json' }); }
            });
          });
        };

        for (const bin of binConfig) {
          const status = await spawnWorker(bin);
          if (status.reason !== 'spawn_error_enoent') return status;
        }
        return { ok: false, reason: 'spawn_error' };
      } catch { return { ok: false, reason: 'spawn_error' }; }
      finally { readyzInFlight = null; }
    })();

    const ok = await readyzInFlight;
    readyzCache = { time: Date.now(), ok };
    return ok;
  };

  checks.worker = await checkWorker();
  
  const ok = checks.postgres.ok && checks.mongo.ok && checks.worker.ok;
  res.status(ok ? 200 : 503).json(checks);
});

app.use(express.static(path.join(__dirname, '../../web/dist')));
app.get('/api/*', (req, res) => res.status(404).json({ error: "not_found" }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../../web/dist/index.html')));

const server = app.listen(port, '0.0.0.0', () => log('info', `Server running on port ${port}`));

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  
  log('info', 'Shutting down...');
  const forceTimer = setTimeout(() => process.exit(1), 10000);
  forceTimer.unref();
  
  const closePromise = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections?.();
  await closePromise;
  if (pgPool) await pgPool.end();
  if (mongoClient) await mongoClient.close();
  
  clearTimeout(forceTimer);
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

