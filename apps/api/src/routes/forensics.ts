import express, { Router, type Request, type Response } from 'express';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { ApiError, checkOrigin, getPgErrorCode, getQueryString, parseIsoDate } from '../lib/http.js';
import { WorkerBusyError, WorkerExecutionError, runWorker } from '../services/pyWorker.js';
import { log } from '../logger.js';

interface EntryRow {
  id: string;
  entry_date: string;
  status: 'posted' | 'void_reversal';
}

interface LineRow {
  entry_id: string;
  account_id: string;
  currency: string;
  amount_minor: string;
}

interface AuditRow {
  seq: string;
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  payload_text: string;
  prev_hash: string;
  entry_hash: string;
  created_at_utc: string;
}

const MAX_ENTRIES = 5000;
const MAX_AUDIT = 10000;

const largeJsonParser = express.json({ limit: '2mb' });
const router = Router();

router.get('/scan', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const fromDateRaw = getQueryString(req.query.fromDate);
    const toDateRaw = getQueryString(req.query.toDate);
    const fromDate = fromDateRaw ? parseIsoDate(fromDateRaw, 'invalid_from_date') : null;
    const toDate = toDateRaw ? parseIsoDate(toDateRaw, 'invalid_to_date') : null;
    if (fromDate && toDate && fromDate > toDate) throw new ApiError(400, 'invalid_date_range');
    const includeAudit = req.query.includeAudit !== 'false';

    const { tenantId } = req.authContext;
    const snapshot = await withTenantTx(tenantId, async (client) => {
      const entryRes = await client.query<EntryRow>(
        `SELECT id, entry_date::text AS entry_date, status
         FROM journal_entries
         WHERE tenant_id = $1
           AND ($2::date IS NULL OR entry_date >= $2::date)
           AND ($3::date IS NULL OR entry_date <= $3::date)
         ORDER BY entry_date DESC, created_at DESC, id DESC
         LIMIT $4`,
        [tenantId, fromDate, toDate, MAX_ENTRIES + 1]
      );
      const entriesTruncated = entryRes.rows.length > MAX_ENTRIES;
      const entriesSlice = entriesTruncated ? entryRes.rows.slice(0, MAX_ENTRIES) : entryRes.rows;

      const byEntry = new Map<string, Array<{ accountId: string; currency: string; amountMinor: string }>>();
      if (entriesSlice.length > 0) {
        const entryIds = entriesSlice.map((e) => e.id);
        const lineRes = await client.query<LineRow>(
          `SELECT entry_id, account_id, currency, amount_minor::text AS amount_minor
           FROM journal_lines
           WHERE tenant_id = $1 AND entry_id = ANY($2::uuid[])`,
          [tenantId, entryIds]
        );
        for (const l of lineRes.rows) {
          const list = byEntry.get(l.entry_id) ?? [];
          list.push({ accountId: l.account_id, currency: l.currency, amountMinor: l.amount_minor });
          byEntry.set(l.entry_id, list);
        }
      }

      const entries = entriesSlice.map((e) => ({
        id: e.id,
        entryDate: e.entry_date,
        status: e.status,
        lines: byEntry.get(e.id) ?? [],
      }));

      let auditEvents: Array<Record<string, string>> | null = null;
      let auditTruncated = false;
      if (includeAudit) {
        const auditRes = await client.query<AuditRow>(
          `SELECT seq::text AS seq, actor, action, entity_type, entity_id, payload::text AS payload_text,
                  prev_hash, entry_hash,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc
           FROM audit_events
           WHERE tenant_id = $1
           ORDER BY seq ASC
           LIMIT $2`,
          [tenantId, MAX_AUDIT + 1]
        );
        auditTruncated = auditRes.rows.length > MAX_AUDIT;
        const slice = auditTruncated ? auditRes.rows.slice(0, MAX_AUDIT) : auditRes.rows;
        auditEvents = slice.map((r) => ({
          seq: r.seq,
          actor: r.actor,
          action: r.action,
          entityType: r.entity_type,
          entityId: r.entity_id,
          payloadText: r.payload_text,
          prevHash: r.prev_hash,
          entryHash: r.entry_hash,
          createdAtUtc: r.created_at_utc,
        }));
      }

      return { entries, entriesTruncated, auditEvents, auditTruncated };
    });

    const report = await runWorker<Record<string, unknown>>(
      'forensics',
      {
        tenantId,
        entries: snapshot.entries,
        auditEvents: snapshot.auditEvents,
      },
      15_000
    );

    res.json({
      fromDate,
      toDate,
      entriesTruncated: snapshot.entriesTruncated,
      auditTruncated: snapshot.auditTruncated,
      ...report,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    if (err instanceof WorkerBusyError) {
      res.status(503).json({ error: 'worker_busy' });
      return;
    }
    if (err instanceof WorkerExecutionError) {
      log('error', 'forensics_worker_failed', { code: err.code });
      res.status(err.isInputError ? 422 : 503).json({ error: err.code });
      return;
    }
    log('error', 'forensics_scan_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});
router.post(
  '/eval-rule',
  checkOrigin,
  authMiddleware,
  requireRole(['owner', 'accountant']),
  largeJsonParser,
  async (req: Request, res: Response): Promise<void> => {
    if (!req.authContext) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    try {
      const { rule, context } = req.body;
      const result = await runWorker<Record<string, unknown>>('eval-rule', { rule, context }, 5_000);
      res.json(result);
    } catch (err) {
      if (err instanceof WorkerExecutionError) {
        res.status(422).json({ error: err.code, detail: err.detail });
        return;
      }
      res.status(500).json({ error: 'internal_error' });
    }
  }
);

router.post(
  '/export-pdf',
  checkOrigin,
  authMiddleware,
  requireRole(['owner', 'accountant']),
  largeJsonParser,
  async (req: Request, res: Response): Promise<void> => {
    if (!req.authContext) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    try {
      const { sha256, total, timestamp } = req.body;
      const result = await runWorker<Record<string, unknown>>('export-pdf', { sha256, total, timestamp }, 15_000);
      if (typeof result.pdfSha256 === 'string') {
        res.setHeader('X-PDF-SHA256', result.pdfSha256);
      }
      res.json(result);
    } catch (err) {
      if (err instanceof WorkerExecutionError) {
        res.status(422).json({ error: err.code, detail: err.detail });
        return;
      }
      res.status(500).json({ error: 'internal_error' });
    }
  }
);


export default router;