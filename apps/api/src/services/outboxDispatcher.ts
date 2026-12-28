import { withDbClient, withTenantTx } from '../db/pg.js';
import { getLedgerEventsCollection, isMongoConfigured } from '../db/mongo.js';
import { log } from '../logger.js';

const MAX_ATTEMPTS = 5;
const DEFAULT_BATCH = 25;

interface ClaimedOutboxRow {
  id: string;
  tenant_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  attempts: number;
  created_at: Date;
}

export interface DispatchSummary {
  skipped: boolean;
  reason?: string;
  tenantsProcessed: number;
  claimed: number;
  dispatched: number;
  failed: number;
  deadLettered: number;
}

let inFlight: Promise<DispatchSummary> | null = null;
let pollTimer: NodeJS.Timeout | null = null;

function sanitizeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : 'dispatch_error';
  return msg.replace(/[\r\n]+/g, ' ').slice(0, 250);
}

export async function dispatchTenantOutbox(tenantId: string, maxBatch = DEFAULT_BATCH): Promise<DispatchSummary> {
  const summary: DispatchSummary = {
    skipped: false,
    tenantsProcessed: 0,
    claimed: 0,
    dispatched: 0,
    failed: 0,
    deadLettered: 0,
  };

  if (!isMongoConfigured()) {
    return { ...summary, skipped: true, reason: 'mongo_unset' };
  }

  const boundedBatch = Math.max(1, Math.min(maxBatch, 100));
  const claimedRows = await withTenantTx(tenantId, async (client) => {
    const { rows } = await client.query<ClaimedOutboxRow>(
      `WITH candidate AS (
         SELECT id
         FROM outbox_events
         WHERE tenant_id = $1
           AND status = 'pending'
           AND available_at <= now()
           AND (locked_at IS NULL OR locked_at < now() - interval '60 seconds')
         ORDER BY available_at ASC, created_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE outbox_events oe
       SET locked_at = now()
       FROM candidate c
       WHERE oe.id = c.id
       RETURNING oe.id, oe.tenant_id, oe.aggregate_type, oe.aggregate_id, oe.event_type, oe.payload, oe.attempts, oe.created_at`,
      [tenantId, boundedBatch]
    );
    return rows;
  });

  if (claimedRows.length === 0) return summary;
  summary.tenantsProcessed = 1;
  summary.claimed = claimedRows.length;

  const succeededIds: string[] = [];
  const failures: Array<{ id: string; error: string }> = [];

  try {
    const col = await getLedgerEventsCollection();
    for (const row of claimedRows) {
      try {
        await col.updateOne(
          { _id: row.id },
          {
            $setOnInsert: {
              tenantId: row.tenant_id,
              aggregateType: row.aggregate_type,
              aggregateId: row.aggregate_id,
              eventType: row.event_type,
              payload: row.payload,
              createdAt: row.created_at,
              dispatchedAt: new Date(),
            },
          },
          { upsert: true }
        );
        succeededIds.push(row.id);
      } catch (err) {
        failures.push({ id: row.id, error: sanitizeError(err) });
      }
    }
  } catch (err) {
    const reason = sanitizeError(err);
    for (const row of claimedRows) {
      failures.push({ id: row.id, error: reason });
    }
  }

  await withTenantTx(tenantId, async (client) => {
    if (succeededIds.length > 0) {
      await client.query(
        `UPDATE outbox_events
         SET status = 'dispatched', dispatched_at = now(), locked_at = NULL, last_error = NULL
         WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND status = 'pending'`,
        [tenantId, succeededIds]
      );
      summary.dispatched = succeededIds.length;
    }

    for (const fail of failures) {
      const { rows } = await client.query<{ status: string }>(
        `UPDATE outbox_events
         SET attempts = attempts + 1,
             status = CASE WHEN attempts + 1 >= $3 THEN 'dead_letter' ELSE 'pending' END,
             available_at = now() + make_interval(secs => LEAST(300, 1 << LEAST(attempts + 1, 8))),
             locked_at = NULL,
             last_error = $4
         WHERE tenant_id = $1 AND id = $2 AND status = 'pending'
         RETURNING status`,
        [tenantId, fail.id, MAX_ATTEMPTS, fail.error]
      );
      summary.failed += 1;
      if (rows[0]?.status === 'dead_letter') summary.deadLettered += 1;
    }
  });

  return summary;
}

export async function dispatchAllPendingOutbox(maxTenants = 25, maxPerTenant = DEFAULT_BATCH): Promise<DispatchSummary> {
  if (!isMongoConfigured()) {
    return { skipped: true, reason: 'mongo_unset', tenantsProcessed: 0, claimed: 0, dispatched: 0, failed: 0, deadLettered: 0 };
  }
  if (!process.env.DATABASE_URL) {
    return { skipped: true, reason: 'postgres_unset', tenantsProcessed: 0, claimed: 0, dispatched: 0, failed: 0, deadLettered: 0 };
  }
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const total: DispatchSummary = {
      skipped: false,
      tenantsProcessed: 0,
      claimed: 0,
      dispatched: 0,
      failed: 0,
      deadLettered: 0,
    };

    const tenantIds = await withDbClient(async (client) => {
      const { rows } = await client.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM resolve_pending_outbox_tenants($1)',
        [Math.max(1, Math.min(maxTenants, 100))]
      );
      return rows.map((r) => r.tenant_id);
    });

    for (const tenantId of tenantIds) {
      try {
        const res = await dispatchTenantOutbox(tenantId, maxPerTenant);
        total.tenantsProcessed += res.tenantsProcessed;
        total.claimed += res.claimed;
        total.dispatched += res.dispatched;
        total.failed += res.failed;
        total.deadLettered += res.deadLettered;
      } catch {
        log('error', 'outbox_tenant_dispatch_failed', { tenantId });
      }
    }
    return total;
  })().finally(() => {
    inFlight = null;
  });

  return inFlight;
}

export function kickOutboxDispatch(): void {
  if (!isMongoConfigured() || !process.env.DATABASE_URL) return;
  setImmediate(() => {
    dispatchAllPendingOutbox().catch(() => {
      log('error', 'outbox_kick_failed');
    });
  });
}

export function startOutboxScheduler(): void {
  kickOutboxDispatch();
  const rawMs = process.env.OUTBOX_POLL_INTERVAL_MS;
  if (!rawMs || !/^[1-9]\d*$/.test(rawMs)) return;
  const intervalMs = Math.max(5000, parseInt(rawMs, 10));
  pollTimer = setInterval(() => {
    dispatchAllPendingOutbox().catch(() => {
      log('error', 'outbox_poll_failed');
    });
  }, intervalMs);
  pollTimer.unref();
}

export async function stopOutboxScheduler(): Promise<void> {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (inFlight) {
    try {
      await inFlight;
    } catch {
      log('error', 'outbox_drain_failed');
    }
  }
}