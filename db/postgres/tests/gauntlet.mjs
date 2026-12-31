import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');

const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_URL;
if (!appUrl || !adminUrl) {
  throw new Error('DATABASE_URL and DATABASE_ADMIN_URL are both required');
}

function findSeqScans(node, tableName, hits = []) {
  if (!node || typeof node !== 'object') return hits;
  if (node['Node Type'] === 'Seq Scan' && node['Relation Name'] === tableName) {
    hits.push(node);
  }
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) findSeqScans(child, tableName, hits);
  }
  return hits;
}

async function seedTenant(pool, tenantId, label, { withInrAccounts = false } = {}) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await c.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [
      tenantId,
      `gauntlet-${label}-${tenantId.slice(0, 8)}`,
      `Gauntlet ${label}`,
    ]);
    await c.query(
      "INSERT INTO fiscal_periods (tenant_id, period_range, status) VALUES ($1, '[2026-01-01, 2026-12-31]', 'open')",
      [tenantId],
    );
    let acctA = null;
    let acctB = null;
    if (withInrAccounts) {
      acctA = crypto.randomUUID();
      acctB = crypto.randomUUID();
      await c.query(
        'INSERT INTO accounts (id, tenant_id, code, name, account_type, currency) VALUES ($1, $2, $3, $4, $5, $6), ($7, $2, $8, $9, $10, $11)',
        [acctA, tenantId, 'A-100', 'Asset INR', 'asset', 'INR', acctB, 'B-200', 'Liability INR', 'liability', 'INR'],
      );
    }
    await c.query('COMMIT');
    return { acctA, acctB };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function runSerializableTransfer(pool, tenantId, fromAcct, toAcct, amountMinor, idemKey) {
  const orderedIds = [fromAcct, toAcct].sort();
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await c.query(
        'SELECT id FROM accounts WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE',
        [tenantId, orderedIds],
      );
      const entryId = crypto.randomUUID();
      await c.query(
        'INSERT INTO journal_entries (id, tenant_id, entry_date, description, idempotency_key, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [entryId, tenantId, '2026-06-15', `Storm ${idemKey}`, idemKey, 'gauntlet'],
      );
      await c.query(
        'INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5), ($1, $2, $6, $4, $7)',
        [tenantId, entryId, fromAcct, 'INR', amountMinor, toAcct, -amountMinor],
      );
      await c.query(
        'INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_type, payload) VALUES ($1, $2, $3, $4, $5)',
        [tenantId, 'journal_entry', entryId, 'journal.posted', JSON.stringify({ entryId, idemKey })],
      );
      await c.query('COMMIT');
      return { entryId, attempts: attempt };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      if ((err.code === '40001' || err.code === '40P01') && attempt < 6) {
        await new Promise((r) => setTimeout(r, 15 * attempt + Math.floor(Math.random() * 25)));
        continue;
      }
      throw err;
    } finally {
      c.release();
    }
  }
  throw new Error(`Exceeded serialization retries for ${idemKey}`);
}

async function claimLeaseBatch(pool, tenantId, limit) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const res = await c.query(
      `WITH claimed AS (
         SELECT id
         FROM outbox_events
         WHERE tenant_id = $1
           AND status = 'pending'
           AND available_at <= now()
           AND (locked_at IS NULL OR locked_at < now() - interval '60 seconds')
         ORDER BY available_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE outbox_events oe
       SET locked_at = now(), attempts = oe.attempts + 1
       FROM claimed
       WHERE oe.id = claimed.id
       RETURNING oe.id`,
      [tenantId, limit],
    );
    await c.query('COMMIT');
    return res.rows.map((r) => r.id);
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function runExplainCheck(pool, tenantId, label, targetTable, sql, params) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const res = await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    await c.query('ROLLBACK');
    const doc = res.rows[0]?.['QUERY PLAN'];
    assert.ok(Array.isArray(doc) && doc[0]?.Plan, `${label}: missing EXPLAIN JSON plan`);
    const execMs = doc[0]['Execution Time'];
    const plan = doc[0].Plan;
    const totalBlocks = (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);
    const seqScans = findSeqScans(plan, targetTable);
    assert.equal(seqScans.length, 0, `${label}: unexpected Seq Scan on ${targetTable} plan=${JSON.stringify(plan)}`);
    assert.ok(execMs < 250, `${label}: execution time ${execMs}ms >= 250ms`);
    assert.ok(totalBlocks <= 2000, `${label}: buffer blocks ${totalBlocks} > 2000`);
    console.log(JSON.stringify({ check: label, nodeType: plan['Node Type'], execMs, totalBlocks, status: 'PASS' }));
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function main() {
  const singlePool = new Pool({ connectionString: appUrl, max: 1, connectionTimeoutMillis: 10000 });
  const appPool = new Pool({ connectionString: appUrl, max: 8, connectionTimeoutMillis: 10000 });
  const adminPool = new Pool({ connectionString: adminUrl, max: 2, connectionTimeoutMillis: 10000 });

  try {
    const roleRow = (
      await singlePool.query(
        'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      )
    ).rows[0];
    assert.equal(roleRow.current_user, 'ironledger_app', 'Gauntlet must run as non-superuser ironledger_app');
    assert.equal(roleRow.rolsuper, false);
    assert.equal(roleRow.rolbypassrls, false);

    const tenantA = crypto.randomUUID();
    const tenantB = crypto.randomUUID();
    const tenantC = crypto.randomUUID();
    const tenantLease = crypto.randomUUID();
    const tenantOutbox = crypto.randomUUID();

    const { acctA, acctB } = await seedTenant(appPool, tenantA, 'a', { withInrAccounts: true });
    await seedTenant(appPool, tenantB, 'b');
    await seedTenant(appPool, tenantC, 'c');
    await seedTenant(appPool, tenantLease, 'lease');
    const outboxAccts = await seedTenant(appPool, tenantOutbox, 'outbox', { withInrAccounts: true });

    // (a) Pooled max:1 FORCE RLS leak test across physical connection reuse
    const c1 = await singlePool.connect();
    let pid1;
    try {
      await c1.query('BEGIN');
      await c1.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
      pid1 = (await c1.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      assert.equal((await c1.query('SELECT count(*)::int AS c FROM tenants')).rows[0].c, 1);
      await c1.query('COMMIT');
    } finally {
      c1.release();
    }

    const c2 = await singlePool.connect();
    try {
      const pid2 = (await c2.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      assert.equal(pid2, pid1, 'Pool(max:1) did not reuse physical backend connection');
      const leakedTenant = (await c2.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v;
      assert.ok(!leakedTenant, `app.tenant_id leaked across commits: ${leakedTenant}`);
      assert.equal((await c2.query('SELECT count(*)::int AS c FROM tenants')).rows[0].c, 0);
      assert.equal((await c2.query('SELECT count(*)::int AS c FROM journal_entries')).rows[0].c, 0);
      assert.equal((await c2.query('SELECT count(*)::int AS c FROM audit_events')).rows[0].c, 0);

      await c2.query('BEGIN');
      await c2.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
      const seen = (await c2.query('SELECT id FROM tenants')).rows.map((r) => r.id);
      assert.deepEqual(seen, [tenantB]);
      assert.equal((await c2.query('SELECT count(*)::int AS c FROM accounts')).rows[0].c, 0);
      await c2.query('COMMIT');
    } finally {
      c2.release();
    }
    console.log('PASS: (a) Pooled max:1 FORCE RLS isolation');

    // (b) Concurrent A->B / B->A SERIALIZABLE storm + SKIP LOCKED lease storm
    const jobs = [];
    for (let i = 0; i < 12; i += 1) {
      const from = i % 2 === 0 ? acctA : acctB;
      const to = i % 2 === 0 ? acctB : acctA;
      jobs.push(runSerializableTransfer(appPool, tenantA, from, to, 1000 + i, `storm-${i}`));
    }
    const stormResults = await Promise.all(jobs);
    assert.equal(stormResults.length, 12);

    const checkBal = await appPool.connect();
    try {
      await checkBal.query('BEGIN');
      await checkBal.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
      const bad = await checkBal.query(
        'SELECT entry_id FROM journal_lines WHERE tenant_id = $1 GROUP BY entry_id HAVING SUM(amount_minor::numeric) <> 0',
        [tenantA],
      );
      assert.equal(bad.rowCount, 0, 'Unbalanced journal entry found after storm');
      await checkBal.query('COMMIT');
    } finally {
      checkBal.release();
    }

    const leaseInsert = await appPool.connect();
    try {
      await leaseInsert.query('BEGIN');
      await leaseInsert.query("SELECT set_config('app.tenant_id', $1, true)", [tenantLease]);
      await leaseInsert.query(
        `INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_type, payload)
         SELECT $1, 'lease_test', gen_random_uuid(), 'lease.test', jsonb_build_object('i', g)
         FROM generate_series(1, 20) AS g`,
        [tenantLease],
      );
      await leaseInsert.query('COMMIT');
    } finally {
      leaseInsert.release();
    }
    const batches = await Promise.all([
      claimLeaseBatch(appPool, tenantLease, 6),
      claimLeaseBatch(appPool, tenantLease, 6),
      claimLeaseBatch(appPool, tenantLease, 6),
      claimLeaseBatch(appPool, tenantLease, 6),
    ]);
    const allClaimed = batches.flat();
    assert.equal(allClaimed.length, 20, `Expected 20 claims, got ${allClaimed.length}`);
    assert.equal(new Set(allClaimed).size, 20, 'Duplicate outbox lease claim detected');
    console.log('PASS: (b) Concurrent A->B/B->A storm & SKIP LOCKED lease uniqueness');

    // (c) 1-paisa audit tamper pinpoint (CI-only superuser trigger toggle)
    const auditClient = await appPool.connect();
    try {
      await auditClient.query('BEGIN');
      await auditClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantC]);
      for (let i = 1; i <= 5; i += 1) {
        await auditClient.query(
          `INSERT INTO audit_events (tenant_id, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash)
           VALUES ($1, 'gauntlet', 'post', 'entry', $2, $3::jsonb, $4, 'placeholder')`,
          [tenantC, `e-${i}`, JSON.stringify({ amount_minor: 10000 + i }), '0'.repeat(64)],
        );
      }
      const before = (
        await auditClient.query(
          'SELECT is_valid, broken_seq, total_checked FROM verify_audit_chain($1)',
          [tenantC],
        )
      ).rows[0];
      assert.equal(before.is_valid, true);
      assert.equal(before.broken_seq, null);
      assert.equal(String(before.total_checked), '5');

      await auditClient.query('COMMIT');

      await auditClient.query('BEGIN');
      try {
        await auditClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
        await assert.rejects(
          () => auditClient.query('SELECT * FROM verify_audit_chain($1)', [tenantC]),
          /tenant_mismatch/,
        );
      } finally {
        await auditClient.query('ROLLBACK').catch(() => {});
      }
    } finally {
      auditClient.release();
    }

    const su = await adminPool.connect();
    try {
      await su.query('BEGIN');
      await su.query('ALTER TABLE audit_events DISABLE TRIGGER trg_audit_events_immutable');
      const upd = await su.query(
        `UPDATE audit_events
         SET payload = jsonb_set(payload, '{amount_minor}', to_jsonb((payload->>'amount_minor')::bigint + 1))
         WHERE tenant_id = $1 AND seq = 3`,
        [tenantC],
      );
      assert.equal(upd.rowCount, 1);
      await su.query('ALTER TABLE audit_events ENABLE TRIGGER trg_audit_events_immutable');
      await su.query('COMMIT');
      const trg = (
        await su.query("SELECT tgenabled FROM pg_trigger WHERE tgname = 'trg_audit_events_immutable'")
      ).rows[0];
      assert.equal(trg.tgenabled, 'O', 'Immutable trigger was not re-enabled');
    } catch (err) {
      await su.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      su.release();
    }

    const verifyTamper = await appPool.connect();
    try {
      await verifyTamper.query('BEGIN');
      await verifyTamper.query("SELECT set_config('app.tenant_id', $1, true)", [tenantC]);
      const after = (
        await verifyTamper.query(
          'SELECT is_valid, broken_seq, total_checked FROM verify_audit_chain($1)',
          [tenantC],
        )
      ).rows[0];
      assert.equal(after.is_valid, false, 'Expected broken audit chain after 1-paisa flip');
      assert.equal(String(after.broken_seq), '3', `Expected broken_seq=3, got ${after.broken_seq}`);
      await verifyTamper.query('COMMIT');
    } finally {
      verifyTamper.release();
    }
    console.log('PASS: (c) 1-paisa audit tamper pinpointed seq=3');

    // (d) Outbox lease-expiry recovery & 1:1 journal convergence
    await runSerializableTransfer(appPool, tenantOutbox, outboxAccts.acctA, outboxAccts.acctB, 5000, 'outbox-rec-1');
    const discovered1 = (await appPool.query('SELECT tenant_id FROM resolve_pending_outbox_tenants(100)')).rows;
    assert.ok(discovered1.some((r) => r.tenant_id === tenantOutbox), 'Outbox tenant not discovered initially');

    const obClient = await appPool.connect();
    try {
      await obClient.query('BEGIN');
      await obClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantOutbox]);
      // Simulate worker 1 lease expired after transient failure
      await obClient.query(
        `UPDATE outbox_events
         SET attempts = 1, locked_at = now() - interval '90 seconds', last_error = 'simulated_timeout'
         WHERE tenant_id = $1 AND status = 'pending'`,
        [tenantOutbox],
      );
      await obClient.query('COMMIT');
    } finally {
      obClient.release();
    }

    const discovered2 = (await appPool.query('SELECT tenant_id FROM resolve_pending_outbox_tenants(100)')).rows;
    assert.ok(discovered2.some((r) => r.tenant_id === tenantOutbox), 'Expired outbox lease not rediscovered');

    const reclaim = await appPool.connect();
    try {
      await reclaim.query('BEGIN');
      await reclaim.query("SELECT set_config('app.tenant_id', $1, true)", [tenantOutbox]);
      const claimed = (
        await reclaim.query(
          `SELECT id FROM outbox_events
           WHERE tenant_id = $1 AND status = 'pending' AND locked_at < now() - interval '60 seconds'
           FOR UPDATE SKIP LOCKED`,
          [tenantOutbox],
        )
      ).rows;
      assert.equal(claimed.length, 1);
      await reclaim.query(
        `UPDATE outbox_events
         SET status = 'dispatched', dispatched_at = now(), locked_at = NULL, last_error = NULL, attempts = attempts + 1
         WHERE id = $1`,
        [claimed[0].id],
      );
      const summary = (
        await reclaim.query(
          `SELECT
             (SELECT count(*)::int FROM outbox_events WHERE tenant_id = $1 AND status = 'pending') AS pending,
             (SELECT count(*)::int FROM outbox_events WHERE tenant_id = $1 AND status = 'dispatched' AND attempts = 2) AS dispatched,
             (SELECT count(*)::int FROM journal_entries WHERE tenant_id = $1) AS journals`,
          [tenantOutbox],
        )
      ).rows[0];
      assert.deepEqual(summary, { pending: 0, dispatched: 1, journals: 1 });
      await reclaim.query('COMMIT');
    } finally {
      reclaim.release();
    }
    console.log('PASS: (d) Outbox lease-expiry recovery & convergence');

    // (e) Seed multi-thousand rows and assert indexed EXPLAIN (ANALYZE, BUFFERS) plans
    for (let batch = 0; batch < 2; batch += 1) {
      const sc = await appPool.connect();
      try {
        await sc.query('BEGIN');
        await sc.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        await sc.query(
          `INSERT INTO audit_events (tenant_id, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash)
           SELECT $1, 'seed', 'post', 'entry', 'seed-' || g, jsonb_build_object('g', g), $2, 'placeholder'
           FROM generate_series(1, 500) AS g`,
          [tenantA, '0'.repeat(64)],
        );
        await sc.query('COMMIT');
      } finally {
        sc.release();
      }
    }

    const seedOut = await appPool.connect();
    try {
      await seedOut.query('BEGIN');
      await seedOut.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
      await seedOut.query(
        `INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_type, payload, status, dispatched_at)
         SELECT $1, 'journal_entry', gen_random_uuid(), 'journal.posted', jsonb_build_object('g', g), 'dispatched', now()
         FROM generate_series(1, 2000) AS g`,
        [tenantA],
      );
      await seedOut.query(
        `WITH ins_entries AS (
           INSERT INTO journal_entries (id, tenant_id, entry_date, description, idempotency_key, created_by)
           SELECT gen_random_uuid(), $1, DATE '2026-06-20', 'Seed ' || g, 'seed-idem-' || g, 'gauntlet'
           FROM generate_series(1, 2500) AS g
           RETURNING id, tenant_id
         )
         INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor)
         SELECT e.tenant_id, e.id, v.account_id, 'INR', v.amt
         FROM ins_entries e
         CROSS JOIN (VALUES ($2::uuid, 500::bigint), ($3::uuid, -500::bigint)) AS v(account_id, amt)`,
        [tenantA, acctA, acctB],
      );
      await seedOut.query('COMMIT');

      await seedOut.query('BEGIN');
      await seedOut.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
      await seedOut.query(
        `INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_type, payload, status, dispatched_at)
         SELECT $1, 'journal_entry', gen_random_uuid(), 'journal.posted', jsonb_build_object('g', g), 'dispatched', now()
         FROM generate_series(1, 500) AS g`,
        [tenantB],
      );
      await seedOut.query('COMMIT');
    } finally {
      seedOut.release();
    }

    await adminPool.query('ANALYZE audit_events, outbox_events, journal_entries, journal_lines');

    await runExplainCheck(
      appPool,
      tenantA,
      'explain_audit_events_latest',
      'audit_events',
      'SELECT tenant_id, seq, actor, action FROM audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 50',
      [tenantA],
    );
    await runExplainCheck(
      appPool,
      tenantA,
      'explain_outbox_pending_partial_idx',
      'outbox_events',
      "SELECT id, tenant_id, status, available_at FROM outbox_events WHERE tenant_id = $1 AND status = 'pending' ORDER BY available_at ASC LIMIT 100",
      [tenantA],
    );
    await runExplainCheck(
      appPool,
      tenantA,
      'explain_journal_idempotency_lookup',
      'journal_entries',
      'SELECT id, entry_date, status FROM journal_entries WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenantA, 'seed-idem-42'],
    );
    console.log('PASS: (e) Seeded EXPLAIN (ANALYZE, BUFFERS) index budgets');
  } finally {
    await Promise.allSettled([singlePool.end(), appPool.end(), adminPool.end()]);
  }
}

main().catch((err) => {
  console.error('GAUNTLET_FAILED:', err);
  process.exit(1);
});