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
        // 1. Role Check
        const res = await client.query("SELECT current_user, rolsuper AS is_superuser, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = current_user");
        const r = res.rows[0];
        assert.strictEqual(r.current_user, 'ironledger_app');
        assert.strictEqual(r.is_superuser, false);
        assert.strictEqual(r.rolbypassrls, false);
        assert.strictEqual(r.rolcreaterole, false);
        assert.strictEqual(r.rolcreatedb, false);
        assert.strictEqual(r.rolreplication, false);
        console.log("PASS: Role flags");

        await expectError("Privilege check (create table)", () => client.query('CREATE TABLE x (y int)'), (e) => e.message.includes('permission denied'));
        await expectError("Privilege check (read migrations)", () => client.query('SELECT * FROM schema_migrations'), (e) => e.message.includes('permission denied'));
        console.log("PASS: Privileges restricted");

        // 2. Unset tenant_id
        await client.query("SELECT set_config('app.tenant_id', '', true)");
        const t1 = await client.query('SELECT count(*) FROM tenants');
        assert.strictEqual(t1.rows[0].count, '0');
        const j1 = await client.query('SELECT count(*) FROM journal_entries');
        assert.strictEqual(j1.rows[0].count, '0');
        await expectError("Insert into tenants without tenant_id", 
            () => client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, \'t1\', \'t1\')', [crypto.randomUUID()]), 
            (e) => e.code === '42501'
        );
        console.log("PASS: Unset tenant isolation");

        const tenantA = crypto.randomUUID();
        const tenantB = crypto.randomUUID();

        // 3. Fiscal periods
        await testIsolation(tenantA, async () => {
            await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, \'A\', \'A\')', [tenantA]);
            await client.query(`INSERT INTO fiscal_periods (tenant_id, period_range) VALUES ($1, '[2023-01-01, 2023-12-31]')`, [tenantA]);
            await expectError("Overlapping fiscal period", 
                () => client.query(`INSERT INTO fiscal_periods (tenant_id, period_range) VALUES ($1, '[2023-06-01, 2023-06-30]')`, [tenantA]),
                (e) => e.code === '23P01'
            );
        });
        console.log("PASS: Fiscal periods exclusion");

        // 4/5/6/7 Journal tests
        await testIsolation(tenantA, async () => {
            await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, \'A\', \'A\')', [tenantA]);
            await client.query(`INSERT INTO fiscal_periods (tenant_id, period_range) VALUES ($1, '[2023-01-01, 2023-12-31]')`, [tenantA]);
            const accA = crypto.randomUUID();
            const accB = crypto.randomUUID();
            await client.query('INSERT INTO accounts (id, tenant_id, code, name, account_type, currency) VALUES ($1, $2, \'A1\', \'A1\', \'asset\', \'USD\'), ($3, $2, \'A2\', \'A2\', \'liability\', \'USD\')', [accA, tenantA, accB]);

            // 4. Balanced
            const entryId = crypto.randomUUID();
            await client.query('SET CONSTRAINTS ALL DEFERRED');
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, \'2023-01-15\', \'test\', \'admin\')', [entryId, tenantA]);
            await client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, \'USD\', 100), ($1, $2, $4, \'USD\', -100)', [tenantA, entryId, accA, accB]);
            await client.query('SET CONSTRAINTS ALL IMMEDIATE');
            console.log("PASS: Balanced journal");

            // 5. Unbalanced
            const entryId2 = crypto.randomUUID();
            await client.query('INSERT INTO journal_entries (id, tenant_id, entry_date, description, created_by) VALUES ($1, $2, \'2023-01-15\', \'test\', \'admin\')', [entryId2, tenantA]);
            await client.query('INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor) VALUES ($1, $2, $3, \'USD\', 100)', [tenantA, entryId2, accA]);
            await expectError("Unbalanced journal", () => client.query('SET CONSTRAINTS ALL IMMEDIATE'), (e) => e.message.includes('unbalanced_journal_entry'));
            console.log("PASS: Unbalanced journal (1 line)");
        });

        // 9. Immutability
        await testIsolation(tenantA, async () => {
             await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, \'A\', \'A\')', [tenantA]);
             await client.query('INSERT INTO audit_events (tenant_id, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash) VALUES ($1, \'u\', \'a\', \'t\', \'id\', \'{"x":1}\', \'0\', \'0\'), ($1, \'u\', \'a\', \'t\', \'id\', \'{"x":1}\', \'0\', \'0\')', [tenantA]);
             await expectError("Audit immutability", () => client.query('UPDATE audit_events SET action=\'hacked\''), (e) => e.message.includes('ledger_table_immutable'));
        });
        console.log("PASS: Audit trail chain");

        // 8. Isolation
        await testIsolation(tenantA, async () => {
             await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, \'A\', \'A\')', [tenantA]);
             await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
             const res = await client.query('SELECT count(*) FROM tenants');
             assert.strictEqual(res.rows[0].count, '0');
             console.log("PASS: Cross-tenant isolation");
        });

        // 10. Outbox
        await testIsolation(tenantA, async () => {
            await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, \'A\', \'A\')', [tenantA]);
            await client.query('INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_type, payload) VALUES ($1, \'t\', $1, \'e\', \'{}\')', [tenantA]);
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
            const res = await client.query('SELECT count(*) FROM outbox_events');
            assert.strictEqual(res.rows[0].count, '0');
            console.log("PASS: Outbox isolation");
        });

    } finally {
        await client.query('ROLLBACK');
    }
  } finally {
    client.release();
    await pool.end();
  }
}
runTests();
