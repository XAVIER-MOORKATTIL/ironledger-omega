import express, { Router, type Request, type Response } from 'express';
import { tenantRateLimit } from '../lib/rateLimit.js';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import {
  ApiError,
  checkOrigin,
  getPgErrorCode,
  isPlainObject,
  parseIsoDate,
  parseOptionalText,
  parseUuidParam,
} from '../lib/http.js';
import { WorkerBusyError, WorkerExecutionError, runWorker } from '../services/pyWorker.js';
import { log } from '../logger.js';

interface AccountRow {
  id: string;
  code: string;
  name: string;
  currency: string;
}

interface LedgerLineRow {
  line_id: string;
  entry_id: string;
  entry_date: string;
  currency: string;
  amount_minor: string;
  description: string;
}

const largeJsonParser = express.json({ limit: '2mb' });
const router = Router();

function extractStatementPayload(body: Record<string, unknown>): Record<string, unknown> {
  const filename = parseOptionalText(body.filename, 160, 'invalid_filename') ?? undefined;
  const format = parseOptionalText(body.format, 10, 'invalid_format')?.toLowerCase() ?? undefined;
  const defaultCurrency = parseOptionalText(body.defaultCurrency, 3, 'invalid_currency')?.toUpperCase() ?? undefined;
  const amountMode = parseOptionalText(body.amountMode, 10, 'invalid_amount_mode')?.toLowerCase() ?? undefined;
  const contentBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : undefined;
  const csvText = typeof body.csvText === 'string' ? body.csvText : undefined;

  if (!contentBase64 && !csvText) {
    throw new ApiError(400, 'missing_file_content');
  }
  return { filename, format, defaultCurrency, amountMode, contentBase64, csvText };
}

function handleWorkerError(err: unknown, res: Response, eventName: string): void {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: err.code });
    return;
  }
  if (err instanceof WorkerBusyError) {
    res.status(503).json({ error: 'worker_busy' });
    return;
  }
  if (err instanceof WorkerExecutionError) {
    if (err.isInputError) {
      res.status(422).json({ error: err.code, detail: err.detail });
      return;
    }
    log('error', eventName, { code: err.code });
    res.status(503).json({ error: err.code });
    return;
  }
  log('error', eventName, { code: getPgErrorCode(err) });
  res.status(500).json({ error: 'internal_error' });
}

router.post(
  '/parse',
  checkOrigin,
  authMiddleware,
  requireRole(['owner', 'accountant']),
  largeJsonParser,
  async (req: Request, res: Response): Promise<void> => {
    if (!req.authContext) { res.status(401).json({ error: 'unauthorized' }); return; }
    try {
      const limit = await withTenantTx(req.authContext.tenantId, (client) => tenantRateLimit(client, 'intake_parse', 60, 60));
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, limit.retryAfter ?? 1)));
        res.status(429).json({ error: 'rate_limit_exceeded', retryAfter: Math.max(1, limit.retryAfter ?? 1) });
        return;
      }
      
      if (!isPlainObject(req.body)) throw new ApiError(400, 'invalid_request');
      const statement = extractStatementPayload(req.body);
      const result = await runWorker<Record<string, unknown>>('parse-intake', statement, 12_000);
      res.json(result);
    } catch (err) {
      handleWorkerError(err, res, 'intake_parse_failed');
    }
  }
);

router.post(
  '/reconcile',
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
      if (!isPlainObject(req.body)) throw new ApiError(400, 'invalid_request');
      const accountId = parseUuidParam(req.body.accountId, 'invalid_account_id');
      const fromDate = req.body.fromDate ? parseIsoDate(req.body.fromDate, 'invalid_from_date') : null;
      const toDate = req.body.toDate ? parseIsoDate(req.body.toDate, 'invalid_to_date') : null;
      if (fromDate && toDate && fromDate > toDate) throw new ApiError(400, 'invalid_date_range');

      let toleranceDays = 3;
      if (req.body.toleranceDays !== undefined) {
        if (
          typeof req.body.toleranceDays !== 'number' ||
          !Number.isInteger(req.body.toleranceDays) ||
          req.body.toleranceDays < 0 ||
          req.body.toleranceDays > 30
        ) {
          throw new ApiError(400, 'invalid_tolerance_days');
        }
        toleranceDays = req.body.toleranceDays;
      }

      if (!isPlainObject(req.body.statement)) {
        throw new ApiError(400, 'invalid_statement');
      }
      const statement = extractStatementPayload(req.body.statement);

      const { tenantId } = req.authContext;
      const ledgerData = await withTenantTx(tenantId, async (client) => {
        const acctRes = await client.query<AccountRow>(
          `SELECT id, code, name, currency FROM accounts WHERE tenant_id = $1 AND id = $2`,
          [tenantId, accountId]
        );
        const account = acctRes.rows[0];
        if (!account) throw new ApiError(404, 'account_not_found');

        const lineRes = await client.query<LedgerLineRow>(
          `SELECT jl.id AS line_id,
                  jl.entry_id,
                  je.entry_date::text AS entry_date,
                  jl.currency,
                  jl.amount_minor::text AS amount_minor,
                  je.description
           FROM journal_lines jl
           JOIN journal_entries je
             ON je.tenant_id = jl.tenant_id
            AND je.id = jl.entry_id
           WHERE jl.tenant_id = $1
             AND jl.account_id = $2
             AND ($3::date IS NULL OR je.entry_date >= $3::date)
             AND ($4::date IS NULL OR je.entry_date <= $4::date)
           ORDER BY je.entry_date ASC, jl.created_at ASC, jl.id ASC
           LIMIT 5000`,
          [tenantId, accountId, fromDate, toDate]
        );

        return {
          account,
          lines: lineRes.rows.map((r) => ({
            lineId: r.line_id,
            entryId: r.entry_id,
            entryDate: r.entry_date,
            currency: r.currency,
            amountMinor: r.amount_minor,
            description: r.description,
          })),
        };
      });

      const result = await runWorker<Record<string, unknown>>(
        'reconcile',
        {
          statement,
          ledgerAccount: ledgerData.account,
          ledgerLines: ledgerData.lines,
          toleranceDays,
        },
        15_000
      );

      res.json({
        account: ledgerData.account,
        fromDate,
        toDate,
        ...(result as Record<string, unknown>),
      });
    } catch (err) {
      handleWorkerError(err, res, 'intake_reconcile_failed');
    }
  }
);
router.post(
  '/export-xlsx',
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
      const sheets = req.body.sheets;
      const result = await runWorker<Record<string, unknown>>('export-xlsx', { sheets }, 15_000);
      res.json(result);
    } catch (err) {
      handleWorkerError(err, res, 'export_xlsx_failed');
    }
  }
);


export default router;