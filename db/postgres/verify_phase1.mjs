import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');
import crypto from 'crypto';
import assert from 'assert';

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) { process.exit(1); }
const pool = new Pool({
    connectionString: dbUrl,
    connectionTimeoutMillis: 10000,
    query_timeout: 15000
});

async function runTests() {
  const client = await pool.connect();
  let spCounter = 0;

  async function expectError(label, fn, predicate) {
      const spName = `sp_${++spCounter}`;
      await client.query(`SAVEPOINT ${spName}`);
      try {
          await fn();
          throw new Error(`Expected error for: ${label}`);
      } catch (err) {
          await client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
          if (err.code === '25P02') {
              throw new Error(`Transaction aborted for: ${label}`);
          }
          if (!predicate(err)) {
              console.error(`Unexpected error for ${label}:`, err);
              throw err;
          }
          console.log(`PASS: ${label} (caught expected error)`);
      } finally {
          await client.query(`RELEASE SAVEPOINT ${spName}`);
      }
  }

  async function testIsolation(tenantId, fn) {
      const spName = `sp_${++spCounter}`;
      await client.query(`SAVEPOINT ${spName}`);
      try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
          await fn();
      } finally {
          await client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
          await client.query(`RELEASE SAVEPOINT ${spName}`);
      }
  }

  try {
    await client.query('BEGIN');
    try {
        // 1. Role flags
        const { rows: [r] } = await client.query("SELECT current_user, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = current_user");
        assert.strictEqual(r.current_user, 'ironledger_app');
        assert.strictEqual(r.rolsuper, false);
        assert.strictEqual(r.rolbypassrls, false);
        assert.strictEqual(r.rolcreaterole, false);
        assert.strictEqual(r.rolcreatedb, false);
        assert.strictEqual(r.rolreplication, false);
        await expectError("1. CREATE TABLE fails", () => client.query('CREATE TABLE x (y int)'), (e) => e.code === '42501');
        await expectError("1. SELECT schema_migrations fails", () => client.query('SELECT * FROM schema_migrations'), (e) => e.code === '42501');
        console.log("PASS: 1. Role flags");

        // 2. Unset tenant_id
        await client.query("SELECT set_config('app.tenant_id', '', true)");
        const { rows: [{ count: tCount }] } = await client.query('SELECT count(*) FROM tenants');
        assert.strictEqual(tCount, '0');
        const { rows: [{ count: jCount }] } = await client.query('SELECT count(*) FROM journal_entries');
        assert.strictEqual(jCount, '0');
        await expectError("2. Insert tenant fails", () => client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [crypto.randomUUID(), 'FAIL', 'FAIL']), (e) => e.code === '42501');
        console.log("PASS: 2. Unset tenant_id");

        const tenantA = crypto.randomUUID();
        const tenantB = crypto.randomUUID();

        // 3. Overlapping fiscal_periods
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [tenantA, `tenant-${tenantA.slice(0, 8)}`, 'tenantA']);
        await client.query(`INSERT INTO fiscal_periods (tenant_id, period_range) VALUES ($1, '[2024-01-01, 2024-12-31]')`, [tenantA]);
        await expectError("3. Overlapping fiscal period fails",
            () => client.query(`INSERT INTO fiscal_periods (tenant_id, period_range) VALUES ($1, '[2024-06-01, 2024-06-30]')`, [tenantA]),
            (e) => e.code === '23P01'
        );
        console.log("PASS: 3. Overlapping fiscal_periods");

        // 4. Balanced 2-line BIGINT journal
        const accA = crypto.randomUUID();
        const accB = crypto.randomUUID();
        await client.query('INSERT INTO accounts (id, tenant_id, code, name, account_type, currency) VALUES ($1, $2, $3, $4, $5, $6), ($7, $2, $8, $9, $10, $11)',
            [accA, tenantA, 'A1', 'Asset', 'asset', 'USD', accB, 'A2', 'Liability', 'liability', 'USD']);
        const entryId = crypto.randomUUID();
        await client.query('SET CONSTRAINTS ALL DEFERRED');
        await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [entryId, tenantA, '2024-02-01', 'Test', 'System']);
        await client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5), ($1, $2, $6, $4, $7)', [tenantA, entryId, accA, 'USD', 100, accB, -100]);
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        console.log("PASS: 4. Balanced journal");

        // 5. Unbalanced journals
        await expectError("5a: 1-line journal fails", async () => {
            await client.query('SET CONSTRAINTS ALL DEFERRED');
            const eid = crypto.randomUUID();
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eid, tenantA, '2024-02-02', 'Bad', 'System']);
            await client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5)', [tenantA, eid, accA, 'USD', 100]);
            await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        }, (e) => e.message.includes('unbalanced_journal_entry'));

        await expectError("5b: 2-line unbalanced journal fails", async () => {
            await client.query('SET CONSTRAINTS ALL DEFERRED');
            const eid = crypto.randomUUID();
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eid, tenantA, '2024-02-02', 'Bad', 'System']);
            await client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5), ($1, $2, $6, $4, $7)', [tenantA, eid, accA, 'USD', 100, accB, -90]);
            await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        }, (e) => e.message.includes('unbalanced_journal_entry'));
        console.log("PASS: 5. Unbalanced journals");

        // 6. Empty & mixed-currency
        await expectError("6a: 0-line journal fails", async () => {
            await client.query('SET CONSTRAINTS ALL DEFERRED');
            const eid = crypto.randomUUID();
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eid, tenantA, '2024-02-02', 'Empty', 'System']);
            await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        }, (e) => e.message.includes('unbalanced_journal_entry'));

        const accINR1 = crypto.randomUUID();
        const accINR2 = crypto.randomUUID();
        await client.query('INSERT INTO accounts (id, tenant_id, code, name, account_type, currency) VALUES ($1, $2, $3, $4, $5, $6), ($7, $2, $8, $9, $10, $11)',
            [accINR1, tenantA, 'I1', 'INR1', 'asset', 'INR', accINR2, 'I2', 'INR2', 'liability', 'INR']);
        await expectError("6b: Multi-currency balanced+unbalanced fails", async () => {
            await client.query('SET CONSTRAINTS ALL DEFERRED');
            const eid = crypto.randomUUID();
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eid, tenantA, '2024-02-02', 'Mixed', 'System']);
            await client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5), ($1, $2, $6, $4, $7), ($1, $2, $8, $9, $10)', [tenantA, eid, accINR1, 'INR', 100, accINR2, -100, accA, 'USD', 50]);
            await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        }, (e) => e.message.includes('unbalanced_journal_entry'));
        console.log("PASS: 6. Empty/Mixed journals");

        // 7. Currency & fiscal period guards
        await expectError("7a: Cross-currency fails", async () => {
            await client.query('SET CONSTRAINTS ALL DEFERRED');
            const eid = crypto.randomUUID();
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eid, tenantA, '2024-02-02', 'Cross', 'System']);
            await client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5)', [tenantA, eid, accINR1, 'USD', 100]);
            await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        }, (e) => e.code === '23503');

        await expectError("7b: Date missing fails", async () => {
             await client.query('SET CONSTRAINTS ALL DEFERRED');
             const eid = crypto.randomUUID();
             await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eid, tenantA, '2023-05-01', 'WrongDate', 'System']);
             await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        }, (e) => e.message.includes('fiscal_period_closed_or_missing'));

        await client.query(`UPDATE fiscal_periods SET status = 'closed' WHERE tenant_id = $1`, [tenantA]);
        await expectError("7c: Closed period fails", async () => {
             await client.query('SET CONSTRAINTS ALL DEFERRED');
             const eid = crypto.randomUUID();
             await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eid, tenantA, '2024-02-02', 'Closed', 'System']);
             await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        }, (e) => e.message.includes('fiscal_period_closed_or_missing'));

        await client.query(`INSERT INTO fiscal_periods (tenant_id, period_range, status) VALUES ($1, '[2025-01-01, 2025-12-31]', 'locked')`, [tenantA]);
        await expectError("7d: Unlock locked period fails", () => client.query(`UPDATE fiscal_periods SET status = 'open' WHERE tenant_id = $1 AND status = 'locked'`, [tenantA]), (e) => e.message.includes('fiscal_period_locked'));
        console.log("PASS: 7. Currency/Period guards");

        // 8. Cross-tenant isolation
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
        await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [tenantB, `tenant-${tenantB.slice(0, 8)}`, 'tenantB']);
        const { rows: [{ count: tCountB }] } = await client.query('SELECT count(*) FROM tenants');
        assert.strictEqual(tCountB, '1');
        const { rows: [{ count: jCountB }] } = await client.query('SELECT count(*) FROM journal_entries');
        assert.strictEqual(jCountB, '0');
        const { rows: [{ count: aCountB }] } = await client.query('SELECT count(*) FROM accounts');
        assert.strictEqual(aCountB, '0');
        const { rows: [{ count: jlCountB }] } = await client.query('SELECT count(*) FROM journal_lines');
        assert.strictEqual(jlCountB, '0');

        await client.query(`INSERT INTO fiscal_periods (tenant_id, period_range) VALUES ($1, '[2024-01-01, 2024-12-31]')`, [tenantB]);
        const accB2 = crypto.randomUUID();
        await client.query('INSERT INTO accounts (id, tenant_id, code, name, account_type, currency) VALUES ($1, $2, $3, $4, $5, $6)', [accB2, tenantB, 'B1', 'B1', 'asset', 'USD']);
        const spB = `sp_${++spCounter}`;
        await client.query(`SAVEPOINT ${spB}`);
        try {
            await client.query('SET CONSTRAINTS ALL DEFERRED');
            const eidB = crypto.randomUUID();
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, $3, $4, $5)', [eidB, tenantB, '2024-02-02', 'B', 'Sys']);

            await expectError("8: Insert journal_lines for tenantA fails",
                () => client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5)', [tenantA, eidB, accA, 'USD', 100]),
                (e) => e.code === '42501'
            );

            await expectError("8: Cross tenant account reference fails",
                () => client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, $4, $5)', [tenantB, eidB, accA, 'USD', 100]),
                (e) => e.code === '23503'
            );
        } finally {
            await client.query(`ROLLBACK TO SAVEPOINT ${spB}`);
            await client.query(`RELEASE SAVEPOINT ${spB}`);
        }
        console.log("PASS: 8. Cross-tenant isolation");

        // 9. Immutability & hash-chained
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        await expectError("9: Update journal fails", () => client.query('UPDATE journal_entries SET description = $1', ['hacked']), (e) => e.code === '42501' || e.message.includes('ledger_table_immutable'));

        const bl = (s) => Buffer.byteLength(s, 'utf8');
        const computeHash = (row) => {
            const data = `${row.prev_hash}|${row.seq}|${tenantA}|${bl(row.actor)}:${row.actor}|${bl(row.action)}:${row.action}|${bl(row.entity_type)}:${row.entity_type}|${bl(row.entity_id)}:${row.entity_id}|${bl(row.payload_text)}:${row.payload_text}|${row.created_at_utc}`;
            return crypto.createHash('sha256').update(data).digest('hex');
        };

        await client.query(`INSERT INTO audit_events (tenant_id, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash) VALUES ($1, 'u1', 'create', 'entry', 'id1', '{"a":1}', '0000000000000000000000000000000000000000000000000000000000000000', 'placeholder')`, [tenantA]);
        const r1 = (await client.query('SELECT seq, actor, action, entity_type, entity_id, payload::text AS payload_text, prev_hash, entry_hash, to_char(created_at AT TIME ZONE \'UTC\', \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS created_at_utc FROM audit_events ORDER BY seq ASC')).rows[0];

        await client.query(`INSERT INTO audit_events (tenant_id, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash) VALUES ($1, 'u2', 'update', 'entry', 'id2', '{"a":2}', $2, 'placeholder')`, [tenantA, r1.entry_hash]);
        const r2 = (await client.query('SELECT seq, actor, action, entity_type, entity_id, payload::text AS payload_text, prev_hash, entry_hash, to_char(created_at AT TIME ZONE \'UTC\', \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS created_at_utc FROM audit_events ORDER BY seq DESC LIMIT 1')).rows[0];

        assert.strictEqual(r1.seq, '1');
        assert.strictEqual(r2.seq, '2');
        assert.strictEqual(r1.prev_hash, '0'.repeat(64));
        assert.strictEqual(r2.prev_hash, r1.entry_hash);

        assert.strictEqual(r1.entry_hash, computeHash(r1));
        assert.strictEqual(r2.entry_hash, computeHash(r2));
        const isImmutableErr = (e) => e.code === '42501' || e.message.includes('ledger_table_immutable');
        await expectError("9: Delete journal_entries fails", () => client.query('DELETE FROM journal_entries'), isImmutableErr);
        await expectError("9: Update journal_lines fails", () => client.query('UPDATE journal_lines SET memo = $1', ['hacked']), isImmutableErr);
        await expectError("9: Delete journal_lines fails", () => client.query('DELETE FROM journal_lines'), isImmutableErr);
        await expectError("9: Update audit_events fails", () => client.query('UPDATE audit_events SET action = $1', ['hacked']), isImmutableErr);
        await expectError("9: Delete audit_events fails", () => client.query('DELETE FROM audit_events'), isImmutableErr);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
        const { rows: [{ count: audCountB }] } = await client.query('SELECT count(*) FROM audit_events');
        assert.strictEqual(audCountB, '0');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        console.log("PASS: 9. Immutability/Hash chain");

        // 10. Outbox
        await client.query('INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_type, payload) VALUES ($1, \'t\', $2, \'e\', \'{"x":1}\')', [tenantA, tenantA]);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
        const { rows: [{ count: obCount }] } = await client.query('SELECT count(*) FROM outbox_events');
        assert.strictEqual(obCount, '0');
        console.log("PASS: 10. Outbox visibility");

    } finally {
        await client.query('ROLLBACK');
    }
  } finally {
    client.release();
    await pool.end();
  }
}
runTests().catch((err) => { console.error(err); process.exitCode = 1; });
