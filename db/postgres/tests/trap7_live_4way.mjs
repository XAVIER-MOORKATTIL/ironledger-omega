#!/usr/bin/env node
/**
 * Trap 7: Live 4-way BI parity test (runs in CI postgres-gauntlet).
 * Verifies exact minor-unit equality across:
 *   1) Postgres SQL SUM(amount_minor::numeric) under least-privilege ironledger_app RLS,
 *   2) Live HTTP GET /api/trial-balance?asOf=YYYY-MM-DD JSON,
 *   3) Python Decimal reference,
 *   4) Real TMDL measure 'Total Postings Minor' via tools/verify_bi_parity.py DAX AST.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');

const apiEntry = fileURLToPath(new URL('../../../apps/api/dist/index.js', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_URL;
const mongoUri = process.env.MONGODB_URI;
if (!appUrl || !adminUrl || !mongoUri) {
  throw new Error('DATABASE_URL, DATABASE_ADMIN_URL, and MONGODB_URI are all required');
}
const pyBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');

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
      PYTHON_BIN: pyBin,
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
      assert.equal(res.code, 0, `Expected exit 0 on SIGTERM, got code=${res.code} signal=${res.signal}`);
      assert.equal(res.signal, null, `Expected null signal on SIGTERM exit, got ${res.signal}`);
    }
  } catch (err) {
    if (!proc.exited) proc.child.kill('SIGKILL');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function withRls(pool, tenantId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function setupTenant(client, adminPool, slug, name, periods, journals, nonce) {
  const pwd = `T7!${crypto.randomBytes(9).toString('base64url')}9a`;
  const reg = await client.req('POST', '/api/auth/register', {
    tenantSlug: slug,
    tenantName: name,
    email: `owner@${slug}.test`,
    password: pwd,
  });
  assert.ok(reg.status === 200 || reg.status === 201, `register failed for ${slug}: ${reg.status} ${reg.text}`);

  const tRow = await adminPool.query('SELECT id::text AS id FROM tenants WHERE slug = $1', [slug]);
  const tenantId = tRow.rows[0]?.id;
  assert.ok(tenantId, `tenant row missing for ${slug}`);

  const acc1 = await client.req('POST', '/api/accounts', { code: '1010', name: `Cash-${nonce}`, accountType: 'asset', currency: 'INR' });
  const acc2 = await client.req('POST', '/api/accounts', { code: '4010', name: `Rev-${nonce}`, accountType: 'revenue', currency: 'INR' });
  assert.equal(acc1.status, 201, `acc1 failed: ${acc1.status} ${acc1.text}`);
  assert.equal(acc2.status, 201, `acc2 failed: ${acc2.status} ${acc2.text}`);
  const acc1Id = acc1.json?.account?.id;
  const acc2Id = acc2.json?.account?.id;
  assert.ok(acc1Id && acc2Id, 'missing account IDs');

  for (const [startDate, endDate] of periods) {
    const p = await client.req('POST', '/api/periods', { startDate, endDate });
    assert.equal(p.status, 201, `period ${startDate}..${endDate} failed: ${p.status} ${p.text}`);
  }

  for (const j of journals) {
    const body = {
      entryDate: j.entryDate,
      description: `${j.label}-${nonce}`,
      idempotencyKey: `${j.label}-${nonce}`,
      lines: [
        { accountId: acc1Id, amountMinor: j.amountMinor, currency: 'INR' },
        { accountId: acc2Id, amountMinor: `-${j.amountMinor}`, currency: 'INR' },
      ],
    };
    const res = await client.req('POST', '/api/journals', body, { 'Idempotency-Key': body.idempotencyKey });
    assert.equal(res.status, 201, `journal ${j.label} failed: ${res.status} ${res.text}`);
  }
  return tenantId;
}

async function querySqlTotals(appPool, tenantId, asOf) {
  return withRls(appPool, tenantId, async (c) => {
    const { rows } = await c.query(
      `SELECT
         COALESCE(SUM(jl.amount_minor::numeric) FILTER (WHERE jl.amount_minor > 0), 0)::text AS debit_minor,
         COALESCE(ABS(SUM(jl.amount_minor::numeric) FILTER (WHERE jl.amount_minor < 0)), 0)::text AS credit_minor,
         COALESCE(SUM(jl.amount_minor::numeric), 0)::text AS net_minor
       FROM journal_lines jl
       JOIN journal_entries je ON je.tenant_id = jl.tenant_id AND je.id = jl.entry_id
       WHERE jl.tenant_id = $1 AND je.entry_date <= $2::date`,
      [tenantId, asOf]
    );
    return rows[0];
  });
}

async function queryTenantPostings(appPool, tenantId) {
  return withRls(appPool, tenantId, async (c) => {
    const { rows } = await c.query(
      `SELECT
         jl.id::text AS posting_id,
         jl.tenant_id::text AS tenant_id,
         to_char(je.entry_date, 'YYYYMMDD')::int AS date_key,
         jl.account_id::text AS account_id,
         jl.amount_minor::text AS amount_minor
       FROM journal_lines jl
       JOIN journal_entries je ON je.tenant_id = jl.tenant_id AND je.id = jl.entry_id
       WHERE jl.tenant_id = $1
       ORDER BY je.entry_date ASC, jl.id ASC`,
      [tenantId]
    );
    return rows;
  });
}

async function main() {
  const adminPool = new Pool({ connectionString: adminUrl });
  const appPool = new Pool({ connectionString: appUrl });
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const nonce = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  let proc = null;

  try {
    proc = spawnApi(port, origin);
    await waitReadyz(proc, origin);

    const clientA = new JarClient(origin);
    const clientB = new JarClient(origin);

    const tenantAId = await setupTenant(
      clientA,
      adminPool,
      `t7a-${nonce}`,
      `Trap7 Alpha ${nonce}`,
      [['2026-01-01', '2026-01-31'], ['2026-02-01', '2026-02-28']],
      [
        { label: 't7a-jan', entryDate: '2026-01-12', amountMinor: '9007199254740995' },
        { label: 't7a-feb', entryDate: '2026-02-10', amountMinor: '1234567890124' },
      ],
      nonce
    );
    const tenantBId = await setupTenant(
      clientB,
      adminPool,
      `t7b-${nonce}`,
      `Trap7 Beta ${nonce}`,
      [['2026-01-01', '2026-01-31']],
      [{ label: 't7b-jan', entryDate: '2026-01-15', amountMinor: '555000' }],
      nonce
    );

    const postingsA = await queryTenantPostings(appPool, tenantAId);
    const postingsB = await queryTenantPostings(appPool, tenantBId);
    assert.equal(postingsA.length, 4, `expected 4 lines for tenantA, got ${postingsA.length}`);
    assert.equal(postingsB.length, 2, `expected 2 lines for tenantB, got ${postingsB.length}`);
    assert.ok(postingsA.every((r) => r.tenant_id === tenantAId), 'RLS leak in tenantA postings');
    assert.ok(postingsB.every((r) => r.tenant_id === tenantBId), 'RLS leak in tenantB postings');

    const slices = [
      { label: 'tenantA_pre', client: clientA, tenantId: tenantAId, asOf: '2025-12-31' },
      { label: 'tenantA_jan', client: clientA, tenantId: tenantAId, asOf: '2026-01-31' },
      { label: 'tenantA_feb', client: clientA, tenantId: tenantAId, asOf: '2026-02-28' },
      { label: 'tenantB_feb', client: clientB, tenantId: tenantBId, asOf: '2026-02-28' },
    ];

    const apiChecks = [];
    for (const s of slices) {
      const sql = await querySqlTotals(appPool, s.tenantId, s.asOf);
      const tb = await s.client.req('GET', `/api/trial-balance?asOf=${s.asOf}`);
      assert.equal(tb.status, 200, `trial-balance ${s.label} failed: ${tb.status} ${tb.text}`);
      const inr = (tb.json?.totalsByCurrency || []).find((t) => t.currency === 'INR');
      assert.ok(inr, `missing INR total in ${s.label}`);
      apiChecks.push({
        label: s.label,
        tenant_id: s.tenantId,
        as_of: s.asOf,
        all_balanced: Boolean(tb.json?.allBalanced),
        debit_minor: inr.debitMinor,
        credit_minor: inr.creditMinor,
        net_minor: inr.netMinor,
        sql_debit_minor: sql.debit_minor,
        sql_credit_minor: sql.credit_minor,
        sql_net_minor: sql.net_minor,
      });
    }

    await gracefulStop(proc, 10000);
    proc = null;

    const pyCheck = [
      'import json, sys',
      'from decimal import Decimal',
      'from pathlib import Path',
      'payload = json.load(sys.stdin)',
      'root = Path(payload["repo_root"])',
      'sys.path.insert(0, str(root / "tools"))',
      'from verify_bi_parity import parse_tmdl_measures, evaluate_dax_measure',
      'bi_dir = root / "bi"',
      'def_dir = bi_dir / "IronLedgerOmega.SemanticModel" / "definition"',
      'rls = (def_dir / "roles" / "tenant_rls.tmdl").read_text(encoding="utf-8")',
      'rels = (def_dir / "relationships.tmdl").read_text(encoding="utf-8")',
      'checks = []',
      'rls_ok = "[tenant_id] = USERPRINCIPALNAME()" in rls',
      'checks.append({"id": "tenant_rls_tmdl", "status": "PASS" if rls_ok else "FAIL", "detail": f"has_upn_filter={rls_ok}"})',
      'rels_ok = all(tok in rels for tok in ("fact_journal_postings.tenant_id", "dim_tenant.tenant_id", "fact_journal_postings.date_key", "dim_date.date_key", "crossFilteringBehavior: oneDirection"))',
      'checks.append({"id": "relationships_tmdl", "status": "PASS" if rels_ok else "FAIL", "detail": f"has_tenant_and_date_one_dir={rels_ok}"})',
      'measures = parse_tmdl_measures(bi_dir)',
      'assert "Total Postings Minor" in measures, f"missing measure in {sorted(measures)}"',
      'postings = []',
      'for r in payload["postings"]:',
      '    assert not isinstance(r["amount_minor"], (float, bool))',
      '    amt = Decimal(str(r["amount_minor"]))',
      '    assert amt == amt.to_integral_value()',
      '    postings.append({**r, "date_key": int(r["date_key"]), "amount_minor": amt})',
      'ghost = Decimal(str(evaluate_dax_measure("Total Postings Minor", measures, [], [])))',
      'checks.append({"id": "dax_empty_slice_zero", "status": "PASS" if ghost == 0 else "FAIL", "detail": f"ghost={ghost}"})',
      'for ac in payload["api_checks"]:',
      '    tid, as_of = str(ac["tenant_id"]), str(ac["as_of"])',
      '    as_of_key = int(as_of.replace("-", ""))',
      '    scoped = [r for r in postings if r["tenant_id"] == tid and r["date_key"] <= as_of_key]',
      '    deb_rows = [r for r in scoped if r["amount_minor"] > 0]',
      '    crd_rows = [r for r in scoped if r["amount_minor"] < 0]',
      '    ref_deb = sum((r["amount_minor"] for r in deb_rows), Decimal(0))',
      '    ref_crd = sum((abs(r["amount_minor"]) for r in crd_rows), Decimal(0))',
      '    ref_net = sum((r["amount_minor"] for r in scoped), Decimal(0))',
      '    dax_deb = Decimal(str(evaluate_dax_measure("Total Postings Minor", measures, [], deb_rows)))',
      '    dax_crd = abs(Decimal(str(evaluate_dax_measure("Total Postings Minor", measures, [], crd_rows))))',
      '    dax_net = Decimal(str(evaluate_dax_measure("Total Postings Minor", measures, [], scoped)))',
      '    sql_deb, sql_crd, sql_net = Decimal(ac["sql_debit_minor"]), Decimal(ac["sql_credit_minor"]), Decimal(ac["sql_net_minor"])',
      '    api_deb, api_crd, api_net = Decimal(ac["debit_minor"]), Decimal(ac["credit_minor"]), Decimal(ac["net_minor"])',
      '    ok = bool(ac["all_balanced"]) and (sql_deb == api_deb == ref_deb == dax_deb) and (sql_crd == api_crd == ref_crd == dax_crd) and (sql_net == api_net == ref_net == dax_net == 0)',
      '    checks.append({"id": ac["label"], "status": "PASS" if ok else "FAIL", "detail": f"sql={sql_deb}/{sql_crd}/{sql_net} api={api_deb}/{api_crd}/{api_net} ref={ref_deb}/{ref_crd}/{ref_net} dax={dax_deb}/{dax_crd}/{dax_net}"})',
      'cands = [abs(Decimal(ac[k])) for ac in payload["api_checks"] for k in ("debit_minor", "credit_minor")]',
      'over = [v for v in cands if v > Decimal(9007199254740991)]',
      'drift = [(v, int(float(int(v)))) for v in over if int(float(int(v))) != int(v)]',
      'checks.append({"id": "precision_beyond_ieee754_safe_int", "status": "PASS" if (over and drift) else "FAIL", "detail": f"over_safe={len(over)}, drifting={len(drift)}, sample={drift[0][0]}->{drift[0][1] if drift else None}" if drift else f"over_safe={len(over)}, drifting=0"})',
      'status = "PASS" if all(c["status"] == "PASS" for c in checks) else "FAIL"',
      'print(json.dumps({"suite": "trap7_live_4way", "status": status, "checks": checks}, indent=2))',
      'raise SystemExit(0 if status == "PASS" else 1)',
    ].join('\n');

    const pyRes = spawnSync(pyBin, ['-c', pyCheck], {
      cwd: repoRoot,
      input: JSON.stringify({ repo_root: repoRoot, postings: [...postingsA, ...postingsB], api_checks: apiChecks }),
      encoding: 'utf8',
    });
    if (pyRes.stdout) console.log(pyRes.stdout.trim());
    if (pyRes.stderr) console.error(pyRes.stderr.trim());
    assert.equal(pyRes.status, 0, `trap7_live_4way Python parity check failed (status=${pyRes.status})`);
  } finally {
    if (proc && !proc.exited) {
      proc.child.kill('SIGKILL');
      await proc.exitPromise.catch(() => {});
    }
    await appPool.end();
    await adminPool.end();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ suite: 'trap7_live_4way', status: 'FAIL', error: err instanceof Error ? err.stack || err.message : String(err) }));
  process.exit(1);
});
