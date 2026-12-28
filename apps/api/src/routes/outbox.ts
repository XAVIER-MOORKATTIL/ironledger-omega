import { Router, type Request, type Response } from 'express';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { ApiError, checkOrigin, getPgErrorCode, parseLimit } from '../lib/http.js';
import { dispatchTenantOutbox } from '../services/outboxDispatcher.js';
import { log } from '../logger.js';

interface OutboxRow {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  status: 'pending' | 'dispatched' | 'dead_letter';
  attempts: number;
  available_at: Date;
  dispatched_at: Date | null;
  last_error: string | null;
  created_at: Date;
}

const router = Router();

router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const limit = parseLimit(req.query.limit, 50, 200);
    const { tenantId } = req.authContext;
    const rows = await withTenantTx(tenantId, async (client) => {
      const result = await client.query<OutboxRow>(
        `SELECT id, aggregate_type, aggregate_id, event_type, status, attempts, available_at, dispatched_at, last_error, created_at
         FROM outbox_events
         WHERE tenant_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [tenantId, limit]
      );
      return result.rows;
    });
    res.json({
      events: rows.map((r) => ({
        id: r.id,
        aggregateType: r.aggregate_type,
        aggregateId: r.aggregate_id,
        eventType: r.event_type,
        status: r.status,
        attempts: r.attempts,
        availableAt: r.available_at.toISOString(),
        dispatchedAt: r.dispatched_at ? r.dispatched_at.toISOString() : null,
        lastError: r.last_error,
        createdAt: r.created_at.toISOString(),
      })),
    });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    log('error', 'outbox_list_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/dispatch', checkOrigin, authMiddleware, requireRole(['owner']), async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const summary = await dispatchTenantOutbox(req.authContext.tenantId, 50);
    res.json(summary);
  } catch (err) {
    log('error', 'outbox_manual_dispatch_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;