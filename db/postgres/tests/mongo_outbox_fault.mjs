import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');

const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_URL;
const mongoUri = process.env.MONGODB_URI;
if (!appUrl || !adminUrl || !mongoUri) {
  throw new Error('DATABASE_URL, DATABASE_ADMIN_URL, and MONGODB_URI are all required');
}

const { dispatchTenantOutbox } = await import('../../../apps/api/dist/services/outboxDispatcher.js');
const { getMongoDb, getLedgerEventsCollection, closeMongoClient } = await import(
  '../../../apps/api/dist/db/mongo.js'
);

async function setUpdateFailPoint(db, mode) {
  const cmd = mode === 'off'
    ? { configureFailPoint: 'failCommand', mode: 'off' }
    : {
        configureFailPoint: 'failCommand',
        mode: 'alwaysOn',
        data: { errorCode: 11600, failCommands: ['update'], errorLabels: [] },
      };
  await db.admin().command(cmd);
}

async function main() {
  const adminPool = new Pool({ connectionString: adminUrl, max: 2 });
  const tenantId = crypto.randomUUID();
  const evRecover = crypto.randomUUID();
  const evDead = crypto.randomUUID();
  const aggId = crypto.randomUUID();
  const db = getMongoDb();
  const col = await getLedgerEventsCollection();

  try {
    // Seed tenant + 2 pending outbox events
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await c.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [
        tenantId,
        `mongo-fault-${tenantId.slice(0, 8)}`,
        'Mongo Fault Test',
      ]);
      await c.query(
        `INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, $2, 'journal_entry', $3, 'journal.posted', $4),
                ($5, $2, 'journal_entry', $3, 'journal.posted', $6)`,
        [
          evRecover, tenantId, aggId, JSON.stringify({ seq: 1, amount: '100.00' }),
          evDead, JSON.stringify({ seq: 2, amount: '200.00' }),
        ],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }

    // (m1) Mid-write MongoDB fault injection via failCommand on 'update'
    await setUpdateFailPoint(db, 'alwaysOn');
    const s1 = await dispatchTenantOutbox(tenantId, 10);
    assert.equal(s1.claimed, 2);
    assert.equal(s1.dispatched, 0);
    assert.equal(s1.failed, 2);

    const afterFail = (await adminPool.query(
      'SELECT id, status, attempts, locked_at, last_error FROM outbox_events WHERE tenant_id = $1 ORDER BY id',
      [tenantId],
    )).rows;
    assert.ok(afterFail.every((r) => r.status === 'pending' && r.attempts === 1 && r.locked_at === null && r.last_error));
    assert.equal(await col.countDocuments({ tenantId }), 0, 'failed writes leaked into Mongo');
    console.log('PASS: (m1) Mid-write Mongo failCommand keeps PG rows pending with zero Mongo writes');

    // (m2) Mongo recovery -> clean dispatch of both rows
    await setUpdateFailPoint(db, 'off');
    await adminPool.query(
      'UPDATE outbox_events SET available_at = now() WHERE tenant_id = $1',
      [tenantId],
    );
    const s2 = await dispatchTenantOutbox(tenantId, 10);
    assert.equal(s2.dispatched, 2);
    assert.equal(s2.failed, 0);
    assert.equal(await col.countDocuments({ _id: evRecover }), 1);
    assert.equal(await col.countDocuments({ _id: evDead }), 1);
    console.log('PASS: (m2) Recovery dispatches pending PG rows cleanly to Mongo');

    // (m3) Crash-before-PG-ack replay idempotency ($setOnInsert produces zero duplicates)
    await adminPool.query(
      `UPDATE outbox_events SET status = 'pending', locked_at = NULL, available_at = now() WHERE id = $1`,
      [evRecover],
    );
    const s3 = await dispatchTenantOutbox(tenantId, 10);
    assert.equal(s3.dispatched, 1);
    assert.equal(await col.countDocuments({ _id: evRecover }), 1, 'duplicate doc created on replay');
    console.log('PASS: (m3) Crash-before-PG-ack replay is idempotent (1 doc, zero duplicates)');

    // (m4) 5 consecutive failures -> dead_letter transition
    const evPoison = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
       VALUES ($1, $2, 'journal_entry', $3, 'journal.posted', $4)`,
      [evPoison, tenantId, aggId, JSON.stringify({ seq: 3, amount: '300.00' })],
    );
    await setUpdateFailPoint(db, 'alwaysOn');
    let deadLettered = false;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await adminPool.query('UPDATE outbox_events SET available_at = now() WHERE id = $1', [evPoison]);
      const sa = await dispatchTenantOutbox(tenantId, 10);
      if (sa.deadLettered > 0) deadLettered = true;
    }
    assert.equal(deadLettered, true, 'expected poison event to transition to dead_letter after 5 attempts');
    const poisonRow = (await adminPool.query(
      'SELECT status, attempts FROM outbox_events WHERE id = $1',
      [evPoison],
    )).rows[0];
    assert.equal(poisonRow.status, 'dead_letter');
    assert.equal(poisonRow.attempts, 5);
    assert.equal(await col.countDocuments({ _id: evPoison }), 0);
    console.log('PASS: (m4) 5 consecutive Mongo failures transition PG row to dead_letter');
  } finally {
    await setUpdateFailPoint(db, 'off').catch(() => {});
    await adminPool.end();
    await closeMongoClient();
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('MONGO_OUTBOX_FAULT_FAILED:', err);
  process.exit(1);
});