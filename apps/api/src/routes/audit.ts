import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  ApiError,
  ZERO_HASH,
  getPgErrorCode,
  parseLimit,
  parseNonNegativeBigIntParam,
} from '../lib/http.js';
import { log } from '../logger.js';

interface AuditRow {
  seq: string;
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  payload: Record<string, unknown>;
  payload_text: string;
  prev_hash: string;
  entry_hash: string;
  created_at: Date;
  created_at_utc: string;
}

const VERIFY_BATCH_SIZE = 500;

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function computeExpectedHash(tenantId: string, row: AuditRow): string {
  const canonical =
    `${row.prev_hash}|${row.seq}|${tenantId}|` +
    `${byteLen(row.actor)}:${row.actor}|` +
    `${byteLen(row.action)}:${row.action}|` +
    `${byteLen(row.entity_type)}:${row.entity_type}|` +
    `${byteLen(row.entity_id)}:${row.entity_id}|` +
    `${byteLen(row.payload_text)}:${row.payload_text}|` +
    row.created_at_utc;
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const router = Router();

router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const limit = parseLimit(req.query.limit, 50, 200);
    const afterSeq = parseNonNegativeBigIntParam(req.query.afterSeq, '0', 'invalid_after_seq');
    const { tenantId } = req.authContext;

    const rows = await withTenantTx(tenantId, async (client) => {
      const result = await client.query<AuditRow>(
        `SELECT seq::text AS seq, actor, action, entity_type, entity_id, payload, payload::text AS payload_text,
                prev_hash, entry_hash, created_at,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc
         FROM audit_events
         WHERE tenant_id = $1 AND seq > $2::bigint
         ORDER BY seq ASC
         LIMIT $3`,
        [tenantId, afterSeq, limit]
      );
      return result.rows;
    });

    res.json({
      events: rows.map((r) => ({
        seq: r.seq,
        actor: r.actor,
        action: r.action,
        entityType: r.entity_type,
        entityId: r.entity_id,
        payload: r.payload,
        prevHash: r.prev_hash,
        entryHash: r.entry_hash,
        createdAt: r.created_at.toISOString(),
        createdAtUtc: r.created_at_utc,
      })),
    });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    log('error', 'audit_list_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.get('/verify', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const { tenantId } = req.authContext;
    const verification = await withTenantTx(tenantId, async (client) => {
      let cursor = BigInt(0);
      let expectedSeq = BigInt(1);
      let expectedPrevHash = ZERO_HASH;
      let eventCount = BigInt(0);

      for (;;) {
        const { rows } = await client.query<AuditRow>(
          `SELECT seq::text AS seq, actor, action, entity_type, entity_id, payload, payload::text AS payload_text,
                  prev_hash, entry_hash, created_at,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc
           FROM audit_events
           WHERE tenant_id = $1 AND seq > $2::bigint
           ORDER BY seq ASC
           LIMIT $3`,
          [tenantId, cursor.toString(), VERIFY_BATCH_SIZE]
        );
        if (rows.length === 0) break;

        for (const row of rows) {
          if (BigInt(row.seq) !== expectedSeq) {
            return {
              valid: false as const,
              brokenAtSeq: row.seq,
              reason: 'sequence_gap',
              checkedCount: eventCount.toString(),
            };
          }
          if (row.prev_hash !== expectedPrevHash) {
            return {
              valid: false as const,
              brokenAtSeq: row.seq,
              reason: 'prev_hash_mismatch',
              checkedCount: eventCount.toString(),
            };
          }
          const expectedHash = computeExpectedHash(tenantId, row);
          if (row.entry_hash !== expectedHash) {
            return {
              valid: false as const,
              brokenAtSeq: row.seq,
              reason: 'entry_hash_mismatch',
              checkedCount: eventCount.toString(),
            };
          }
          expectedPrevHash = row.entry_hash;
          cursor = expectedSeq;
          expectedSeq += BigInt(1);
          eventCount += BigInt(1);
        }
      }

      return {
        valid: true as const,
        eventCount: eventCount.toString(),
        lastSeq: cursor.toString(),
        headHash: expectedPrevHash,
      };
    });

    res.json(verification);
  } catch (err) {
    log('error', 'audit_verify_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;