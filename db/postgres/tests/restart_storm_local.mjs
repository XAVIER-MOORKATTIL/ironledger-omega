#!/usr/bin/env node
/**
 * Trap 8: Local mid-storm SIGTERM restart & persistence drill (runs in CI postgres-gauntlet).
 * Spawns compiled apps/api/dist/index.js directly (no npm wrapper) so POSIX SIGTERM reaches Node.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');

const apiEntry = fileURLToPath(new URL('../../../apps/api/dist/index.js', import.meta.url));
const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_URL;
const mongoUri = process.env.MONGODB_URI;
if (!appUrl || !adminUrl || !mongoUri) {
  throw new Error('DATABASE_URL, DATABASE_ADMIN_URL, and MONGODB_URI are all required');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('failed_to_allocate_port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class JarClient {
  constructor(origin) {
    this.origin = origin;
    this.cookies = new Map();
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  capture(headers) {
    const raw = typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
    for (const line of raw) {
      const pair = line.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  async req(method, urlPath, body, extraHeaders = {}, timeoutMs = 10000) {
    const headers = { Origin: this.origin, ...extraHeaders };
    const ck = this.cookieHeader();
    if (ck) headers.Cookie = ck;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(new URL(urlPath, this.origin), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    this.capture(res.headers);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  }
  async safeReq(method, urlPath, body, extraHeaders = {}, timeoutMs = 3000) {
    const t0 = Date.now();
    try {
      const r = await this.req(method, urlPath, body, extraHeaders, timeoutMs);
      return { ok: r.status >= 200 && r.status < 300, status: r.status, json: r.json, ms: Date.now() - t0 };
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 };
    }
  }
}

function spawnApi(port, origin) {
  const child = spawn(process.execPath, [apiEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'test',
      APP_ORIGIN: origin,
      DATABASE_URL: appUrl,
      MONGODB_URI: mongoUri,
      MONGODB_DB_NAME: process.env.MONGODB_DB_NAME || 'ironledger_ci',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutTail = '';
  let stderrTail = '';
  const append = (cur, chunk) => (cur + chunk.toString('utf8')).slice(-2048);
  child.stdout.on('data', (d) => { stdoutTail = append(stdoutTail, d); });
  child.stderr.on('data', (d) => { stderrTail = append(stderrTail, d); });

  const state = { child, exited: false, code: null, signal: null };
  state.logs = () => `stdout=${stdoutTail.trim()} | stderr=${stderrTail.trim()}`;
  state.exitPromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      state.exited = true;
      state.code = code;
      state.signal = signal;
      resolve({ code, signal });
    });
  });
  return state;
}

async function waitReadyz(proc, origin, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (proc.exited) {
      throw new Error(`API exited before /readyz 200 (code=${proc.code}, signal=${proc.signal}): ${proc.logs()}`);
    }
    try {
      const res = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(4000) });
      const json = await res.json().catch(() => null);
      last = { status: res.status, json };
      if (res.status === 200) return json;
    } catch (err) {
      last = { error: err instanceof Error ? err.message : String(err) };
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for /readyz 200: last=${JSON.stringify(last)} | ${proc.logs()}`);
}

async function gracefulStop(proc, timeoutMs = 10000) {
  if (!proc || proc.exited) return;
  proc.child.kill('SIGTERM');
  let timer;
  try {
    const res = await Promise.race([
      proc.exitPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SIGTERM drain exceeded ${timeoutMs}ms: ${proc.logs()}`)), timeoutMs);
      }),
    ]);
    if (process.platform !== 'win32') {
      assert.equal(res.code, 0, `Expected clean exit code 0 on SIGTERM, got code=${res.code} signal=${res.signal} (${proc.logs()})`);
      assert.equal(res.signal, null, `Expected null signal on clean SIGTERM exit, got ${res.signal}`);
    }
  } catch (err) {
    if (!proc.exited) proc.child.kill('SIGKILL');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const adminPool = new Pool({ connectionString: adminUrl });
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const nonce = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const slug = `rst-${nonce}`;
  const pwd = `Rst!${crypto.randomBytes(9).toString('base64url')}9a`;
  const bigMinor = '9007199254740995'; // 2^53 + 3 (strictly > Number.MAX_SAFE_INTEGER)
  const negBigMinor = `-${bigMinor}`;

  let proc1 = null;
  let proc2 = null;

  try {
    // 1. Boot Instance #1 and confirm full readiness
    proc1 = spawnApi(port, origin);
    const ready1 = await waitReadyz(proc1, origin);
    assert.equal(ready1?.postgres?.ok, true, `postgres not ready: ${JSON.stringify(ready1)}`);
    assert.equal(ready1?.mongo?.ok, true, `mongo not ready: ${JSON.stringify(ready1)}`);
    assert.equal(ready1?.worker?.ok, true, `worker not ready: ${JSON.stringify(ready1)}`);

    const client = new JarClient(origin);
    const hz = await client.req('GET', '/healthz');
    assert.equal(hz.status, 200);

    // 2. Register tenant, accounts, fiscal period, and > 2^53-1 balanced journal
    const reg = await client.req('POST', '/api/auth/register', {
      tenantSlug: slug,
      tenantName: `Restart Storm ${nonce}`,
      email: `owner@${slug}.test`,
      password: pwd,
    });
    assert.ok(reg.status === 200 || reg.status === 201, `register failed: ${reg.status} ${reg.text}`);

    const acc1 = await client.req('POST', '/api/accounts', { code: '1010', name: `Cash-${nonce}`, accountType: 'asset', currency: 'INR' });
    const acc2 = await client.req('POST', '/api/accounts', { code: '4010', name: `Rev-${nonce}`, accountType: 'revenue', currency: 'INR' });
    assert.equal(acc1.status, 201, `acc1 failed: ${acc1.status} ${acc1.text}`);
    assert.equal(acc2.status, 201, `acc2 failed: ${acc2.status} ${acc2.text}`);
    const acc1Id = acc1.json?.account?.id;
    const acc2Id = acc2.json?.account?.id;
    assert.ok(acc1Id && acc2Id, 'missing account IDs');

    const per = await client.req('POST', '/api/periods', { startDate: '2026-01-01', endDate: '2026-01-31' });
    assert.equal(per.status, 201, `period failed: ${per.status} ${per.text}`);

    const idemKey = `restart-big-${nonce}`;
    const journalBody = {
      entryDate: '2026-01-12',
      description: `RestartStorm-${nonce}`,
      idempotencyKey: idemKey,
      lines: [
        { accountId: acc1Id, amountMinor: bigMinor, currency: 'INR' },
        { accountId: acc2Id, amountMinor: negBigMinor, currency: 'INR' },
      ],
    };
    const j1 = await client.req('POST', '/api/journals', journalBody, { 'Idempotency-Key': idemKey });
    assert.equal(j1.status, 201, `journal post failed: ${j1.status} ${j1.text}`);
    assert.equal(j1.json?.replayed, false);
    const j1Id = j1.json?.entry?.id;
    assert.ok(j1Id, 'missing journal entry id');

    // 3. Mid-storm SIGTERM drain
    const stormSamples = [];
    const readyzSamples = [];
    const replaySamples = [];
    let stormActive = true;

    const stormLoop = (async () => {
      while (stormActive) {
        const [h, tb, rp] = await Promise.all([
          client.safeReq('GET', '/healthz', undefined, {}, 2500),
          client.safeReq('GET', '/api/trial-balance?asOf=2026-01-31', undefined, {}, 2500),
          client.safeReq('POST', '/api/journals', journalBody, { 'Idempotency-Key': idemKey }, 2500),
        ]);
        stormSamples.push({ tag: 'healthz', ...h }, { tag: 'trial_balance', ...tb }, { tag: 'replay', ...rp });
        replaySamples.push(rp);
        await sleep(20);
      }
    })();

    const readyzLoop = (async () => {
      while (stormActive) {
        const rz = await client.safeReq('GET', '/readyz', undefined, {}, 2000);
        readyzSamples.push(rz);
        await sleep(10);
      }
    })();

    await sleep(60);
    await gracefulStop(proc1, 10000);
    stormActive = false;
    await Promise.allSettled([stormLoop, readyzLoop]);

    const unexpected = [...stormSamples, ...readyzSamples].filter(
      (s) => s.status >= 400 && s.status !== 502 && s.status !== 503 && s.status !== 504
    );
    assert.equal(unexpected.length, 0, `unexpected HTTP errors during SIGTERM storm: ${JSON.stringify(unexpected.slice(0, 5))}`);

    const shuttingDownSamples = readyzSamples.filter((s) => s.status === 503);
    for (const s of shuttingDownSamples) {
      assert.equal(s.json?.postgres?.reason, 'shutting_down', `unexpected 503 /readyz payload: ${JSON.stringify(s.json)}`);
      assert.equal(s.json?.mongo?.reason, 'shutting_down', `unexpected 503 /readyz payload: ${JSON.stringify(s.json)}`);
      assert.equal(s.json?.worker?.reason, 'shutting_down', `unexpected 503 /readyz payload: ${JSON.stringify(s.json)}`);
    }

    for (const rp of replaySamples) {
      if (rp.status > 0 && rp.status < 400) {
        assert.equal(rp.status, 200, `idempotent replay must not return ${rp.status}`);
        assert.equal(rp.json?.entry?.id, j1Id, 'replay returned mismatched entry id');
      }
    }

    // 4. Boot Instance #2 on the same port and prove full durability
    proc2 = spawnApi(port, origin);
    await waitReadyz(proc2, origin);

    const tb2 = await client.req('GET', '/api/trial-balance?asOf=2026-01-31');
    assert.equal(tb2.status, 200, `post-restart trial-balance failed: ${tb2.status} ${tb2.text}`);
    assert.equal(tb2.json?.allBalanced, true);
    const inr = (tb2.json?.totalsByCurrency || []).find((t) => t.currency === 'INR');
    assert.ok(inr, 'missing INR trial-balance total');
    assert.equal(inr.debitMinor, bigMinor);
    assert.equal(inr.creditMinor, bigMinor);
    assert.equal(inr.netMinor, '0');
    assert.equal(inr.balanced, true);
    for (const acc of tb2.json?.accounts || []) {
      assert.equal(acc.lineCount, '1', `unexpected duplicate lineCount for ${acc.code}: ${acc.lineCount}`);
    }

    const postReplay = await client.req('POST', '/api/journals', journalBody, { 'Idempotency-Key': idemKey });
    assert.equal(postReplay.status, 200, `post-restart replay failed: ${postReplay.status}`);
    assert.equal(postReplay.json?.replayed, true);
    assert.equal(postReplay.json?.entry?.id, j1Id);

    const postConflict = await client.req(
      'POST',
      '/api/journals',
      { ...journalBody, description: `Tampered-${nonce}` },
      { 'Idempotency-Key': idemKey }
    );
    assert.equal(postConflict.status, 409);
    assert.equal(postConflict.json?.error, 'idempotency_key_conflict');

    const audit = await client.req('GET', '/api/audit/verify');
    assert.equal(audit.status, 200, `audit verify failed: ${audit.status} ${audit.text}`);
    assert.equal(audit.json?.valid, true);

    const jeCnt = await adminPool.query('SELECT COUNT(*)::text AS cnt FROM journal_entries WHERE id = $1', [j1Id]);
    assert.equal(jeCnt.rows[0]?.cnt, '1');
    const jlAgg = await adminPool.query(
      'SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount_minor::numeric), 0)::text AS net FROM journal_lines WHERE entry_id = $1',
      [j1Id]
    );
    assert.equal(jlAgg.rows[0]?.cnt, '2');
    assert.equal(jlAgg.rows[0]?.net, '0');
    const jlVals = await adminPool.query(
      'SELECT amount_minor::text AS amt FROM journal_lines WHERE entry_id = $1 ORDER BY amount_minor::numeric DESC',
      [j1Id]
    );
    assert.deepEqual(jlVals.rows.map((r) => r.amt), [bigMinor, negBigMinor]);

    await gracefulStop(proc2, 10000);
    proc2 = null;

    console.log(JSON.stringify({
      suite: 'restart_storm_local',
      status: 'PASS',
      storm_samples: stormSamples.length,
      readyz_samples: readyzSamples.length,
      readyz_503_shutting_down: shuttingDownSamples.length,
      unexpected_errors: unexpected.length,
      entry_id: j1Id,
      audit_event_count: audit.json?.eventCount,
    }));
  } finally {
    if (proc1 && !proc1.exited) {
      proc1.child.kill('SIGKILL');
      await proc1.exitPromise.catch(() => {});
    }
    if (proc2 && !proc2.exited) {
      proc2.child.kill('SIGKILL');
      await proc2.exitPromise.catch(() => {});
    }
    await adminPool.end();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ suite: 'restart_storm_local', status: 'FAIL', error: err instanceof Error ? err.stack || err.message : String(err) }));
  process.exit(1);
});
