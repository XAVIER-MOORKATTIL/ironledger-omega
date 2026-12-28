import { Router, type Request, type Response } from 'express';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import {
  ApiError,
  checkOrigin,
  getPgErrorCode,
  getPgErrorMessage,
  insertAuditEvent,
  insertOutboxEvent,
  isPlainObject,
  parseIsoDate,
  parsePeriodStatus,
  parseUuidParam,
  type PeriodStatus,
} from '../lib/http.js';
import { kickOutboxDispatch } from '../services/outboxDispatcher.js';
import { log } from '../logger.js';

interface PeriodRow {
  id: string;
  start_date: string;
  end_date: string;
  status: PeriodStatus;
  closed_at: Date | null;
  closed_by: string | null;
  created_at: Date;
}

const PERIOD_SELECT = `
  id,
  lower(period_range)::text AS start_date,
  (CASE WHEN upper_inc(period_range) THEN upper(period_range) ELSE upper(period_range) - 1 END)::text AS end_date,
  status,
  closed_at,
  closed_by,
  created_at
`;

function mapPeriod(row: PeriodRow) {
  return {
    id: row.id,
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.status,
    closedAt: row.closed_at ? row.closed_at.toISOString() : null,
    closedBy: row.closed_by,
    createdAt: row.created_at.toISOString(),
  };
}

const router = Router();

router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const { tenantId } = req.authContext;
    const rows = await withTenantTx(tenantId, async (client) => {
      const result = await client.query<PeriodRow>(
        `SELECT ${PERIOD_SELECT} FROM fiscal_periods WHERE tenant_id = $1 ORDER BY lower(period_range) DESC`,
        [tenantId]
      );
      return result.rows;
    });
    res.json({ periods: rows.map(mapPeriod) });
  } catch (err) {
    log('error', 'periods_list_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/', checkOrigin, authMiddleware, requireRole(['owner']), async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    if (!isPlainObject(req.body)) throw new ApiError(400, 'invalid_request');
    const startDate = parseIsoDate(req.body.startDate, 'invalid_start_date');
    const endDate = parseIsoDate(req.body.endDate, 'invalid_end_date');
    if (startDate > endDate) throw new ApiError(400, 'invalid_period_range');

    const { tenantId, email } = req.authContext;
    const created = await withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query<PeriodRow>(
        `INSERT INTO fiscal_periods (tenant_id, period_range, status)
         VALUES ($1, daterange($2::date, $3::date, '[]'), 'open')
         RETURNING ${PERIOD_SELECT}`,
        [tenantId, startDate, endDate]
      );
      const period = rows[0];
      if (!period) throw new Error('period_insert_failed');

      await insertAuditEvent(client, {
        tenantId,
        actor: email,
        action: 'period.created',
        entityType: 'fiscal_period',
        entityId: period.id,
        payload: { startDate: period.start_date, endDate: period.end_date, status: period.status },
      });
      await insertOutboxEvent(client, {
        tenantId,
        aggregateType: 'fiscal_period',
        aggregateId: period.id,
        eventType: 'period.created',
        payload: { startDate: period.start_date, endDate: period.end_date, status: period.status },
      });
      return period;
    });

    kickOutboxDispatch();
    res.status(201).json({ period: mapPeriod(created) });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    if (getPgErrorCode(err) === '23P01') {
      res.status(409).json({ error: 'period_overlap' });
      return;
    }
    log('error', 'period_create_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/:id/transition', checkOrigin, authMiddleware, requireRole(['owner']), async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const periodId = parseUuidParam(req.params.id, 'invalid_period_id');
    if (!isPlainObject(req.body)) throw new ApiError(400, 'invalid_request');
    const nextStatus = parsePeriodStatus(req.body.status);

    const { tenantId, email } = req.authContext;
    const updated = await withTenantTx(tenantId, async (client) => {
      const existingRes = await client.query<PeriodRow>(
        `SELECT ${PERIOD_SELECT} FROM fiscal_periods WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, periodId]
      );
      const existing = existingRes.rows[0];
      if (!existing) throw new ApiError(404, 'period_not_found');
      if (existing.status === nextStatus) return existing;
      if (existing.status === 'locked') throw new ApiError(409, 'fiscal_period_locked');

      const updateRes = await client.query<PeriodRow>(
        `UPDATE fiscal_periods
         SET status = $3,
             closed_at = CASE WHEN $3 = 'open' THEN NULL ELSE COALESCE(closed_at, now()) END,
             closed_by = CASE WHEN $3 = 'open' THEN NULL ELSE COALESCE(closed_by, $4) END
         WHERE tenant_id = $1 AND id = $2
         RETURNING ${PERIOD_SELECT}`,
        [tenantId, periodId, nextStatus, email]
      );
      const period = updateRes.rows[0];
      if (!period) throw new ApiError(404, 'period_not_found');

      await insertAuditEvent(client, {
        tenantId,
        actor: email,
        action: 'period.transitioned',
        entityType: 'fiscal_period',
        entityId: period.id,
        payload: { fromStatus: existing.status, toStatus: nextStatus },
      });
      await insertOutboxEvent(client, {
        tenantId,
        aggregateType: 'fiscal_period',
        aggregateId: period.id,
        eventType: 'period.transitioned',
        payload: { fromStatus: existing.status, toStatus: nextStatus },
      });
      return period;
    });

    kickOutboxDispatch();
    res.json({ period: mapPeriod(updated) });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    if (getPgErrorMessage(err).includes('fiscal_period_locked')) {
      res.status(409).json({ error: 'fiscal_period_locked' });
      return;
    }
    log('error', 'period_transition_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;