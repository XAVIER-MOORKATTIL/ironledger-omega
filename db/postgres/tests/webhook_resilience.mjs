import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');

const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_URL;
if (!appUrl || !adminUrl) {
  throw new Error('DATABASE_URL and DATABASE_ADMIN_URL are both required');
}
if (!process.env.WEBHOOK_ENCRYPTION_KEY) {
  process.env.WEBHOOK_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
}
process.env.NODE_ENV = 'test';
process.env.ALLOW_LOOPBACK_TEST_WEBHOOKS = '1';

const { deliverWebhookWithBackoff, encryptWebhookSecret } = await import(
  '../../../apps/api/dist/services/webhookSender.js'
);
const { closePgPool } = await import('../../../apps/api/dist/db/pg.js').catch(() => ({ closePgPool: null }));

async function main() {
  let flakyHits = 0;
  let always500Hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/flaky') {
        flakyHits += 1;
        if (flakyHits === 1) { res.writeHead(429); res.end('rate_limited'); return; }
        if (flakyHits === 2) { res.writeHead(500); res.end('server_error'); return; }
        res.writeHead(200); res.end('ok'); return;
      }
      if (req.url === '/always500') {
        always500Hits += 1;
        res.writeHead(500); res.end('down'); return;
      }
      res.writeHead(404); res.end('not_found');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const adminPool = new Pool({ connectionString: adminUrl, max: 2 });
  const tenantId = crypto.randomUUID();
  const epFlaky = crypto.randomUUID();
  const epDown = crypto.randomUUID();
  const encSecret = encryptWebhookSecret('judge-webhook-secret-' + tenantId);

  try {
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await c.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [
        tenantId,
        `wh-res-${tenantId.slice(0, 8)}`,
        'Webhook Resilience',
      ]);
      await c.query(
        'INSERT INTO webhook_endpoints (id, tenant_id, url, secret_encrypted) VALUES ($1, $2, $3, $4), ($5, $2, $6, $4)',
        [
          epFlaky, tenantId, `http://127.0.0.1:${port}/flaky`, encSecret,
          epDown, `http://127.0.0.1:${port}/always500`,
        ],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }

    // 1. 429 -> 500 -> 200 retry with jittered backoff
    const r1 = await deliverWebhookWithBackoff(
      tenantId,
      epFlaky,
      crypto.randomUUID(),
      { test: 'flaky_recovery' },
      { maxAttempts: 3, baseDelayMs: 20, timeoutMs: 3000 },
    );
    assert.equal(r1.delivered, true, `expected flaky delivery to succeed: ${JSON.stringify(r1)}`);
    assert.equal(r1.attempts, 3);
    assert.equal(r1.status, 200);
    assert.equal(flakyHits, 3);

    const ep1Row = (await adminPool.query(
      'SELECT status, failure_count FROM webhook_endpoints WHERE id = $1',
      [epFlaky],
    )).rows[0];
    assert.equal(ep1Row.status, 'closed');
    assert.equal(ep1Row.failure_count, 0);
    console.log('PASS: (w1) 429 -> 500 -> 200 exponential backoff recovery');

    // 2. 5 consecutive exhausted failures -> DLQ entries + circuit breaker trips OPEN
    for (let i = 1; i <= 5; i++) {
      const r = await deliverWebhookWithBackoff(
        tenantId,
        epDown,
        crypto.randomUUID(),
        { test: 'persistent_500', seq: i },
        { maxAttempts: 2, baseDelayMs: 10, timeoutMs: 3000 },
      );
      assert.equal(r.delivered, false);
      assert.equal(r.attempts, 2);
      assert.equal(r.dlqRecorded, true);
      assert.equal(r.error, 'webhook_http_500');
    }

    const dlqRows = (await adminPool.query(
      'SELECT last_error, attempts FROM webhook_dlq WHERE tenant_id = $1 AND endpoint_id = $2',
      [tenantId, epDown],
    )).rows;
    assert.equal(dlqRows.length, 5);
    assert.ok(dlqRows.every((row) => row.last_error === 'webhook_http_500' && row.attempts === 2));

    const ep2Row = (await adminPool.query(
      'SELECT status, failure_count, next_probe_at FROM webhook_endpoints WHERE id = $1',
      [epDown],
    )).rows[0];
    assert.equal(ep2Row.status, 'open');
    assert.equal(ep2Row.failure_count, 5);
    assert.ok(ep2Row.next_probe_at && new Date(ep2Row.next_probe_at) > new Date());

    // 3. 6th call must short-circuit while OPEN with zero outbound HTTP calls
    const hitsBefore = always500Hits;
    const rOpen = await deliverWebhookWithBackoff(
      tenantId,
      epDown,
      crypto.randomUUID(),
      { test: 'circuit_open_probe' },
      { maxAttempts: 2, baseDelayMs: 10, timeoutMs: 3000 },
    );
    assert.equal(rOpen.circuitOpen, true);
    assert.equal(rOpen.attempts, 0);
    assert.equal(always500Hits, hitsBefore, 'circuit breaker did not block outbound HTTP call');
    console.log('PASS: (w2) Persistent 500 -> 5 DLQ rows + circuit breaker OPEN short-circuit');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await adminPool.end();
    if (typeof closePgPool === 'function') await closePgPool();
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('WEBHOOK_RESILIENCE_FAILED:', err);
  process.exit(1);
});