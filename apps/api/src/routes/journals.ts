import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTenantTx } from '../db/pg.js';
import { parseMinorUnits } from '../lib/security.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import {
  ApiError,
  MAX_BIGINT,
  MIN_BIGINT,
  checkOrigin,
  extractIdempotencyKey,
  getPgErrorCode,
  getPgErrorMessage,
  getQueryString,
  insertAuditEvent,
  insertOutboxEvent,
  isPlainObject,
  parseCurrency,
  parseIsoDate,
  parseLimit,
  parseOptionalText,
  parseText,
  parseUuidParam,
} from '../lib/http.js';
import { kickOutboxDispatch } from '../services/outboxDispatcher.js';
import { log } from '../logger.js';

interface JournalEntryRow {
  id: string;
  entry_date: string;
  description: string;
  source_intake_id: string | null;
  idempotency_key: string | null;
  status: 'posted' | 'void_reversal';
  reversal_of_entry_id: string | null;
  created_by: string;
  created_at: Date;
}

interface JournalLineRow {
  id: string;
  entry_id: string;
  account_id: string;
  currency: string;
  amount_minor: string;
  memo: string | null;
  created_at: Date;
}

interface NormalizedLine {
  accountId: string;
  currency: string;
  amountMinor: string;
  memo: string | null;
}

interface AccountCheckRow {
  id: string;
  currency: string;
  is_active: boolean;
}

const ENTRY_SELECT = `
  id,
  entry_date::text AS entry_date,
  description,
  source_intake_id,
  idempotency_key,
  status,
  reversal_of_entry_id,
  created_by,
  created_at
`;

const LINE_SELECT = `
  id,
  entry_id,
  account_id,
  currency,
  amount_minor::text AS amount_minor,
  memo,
  created_at
`;

function mapEntry(entry: JournalEntryRow, lines: JournalLineRow[]) {
  return {
    id: entry.id,
    entryDate: entry.entry_date,
    description: entry.description,
    sourceIntakeId: entry.source_intake_id,
    idempotencyKey: entry.idempotency_key,
    status: entry.status,
    reversalOfEntryId: entry.reversal_of_entry_id,
    createdBy: entry.created_by,
    createdAt: entry.created_at.toISOString(),
    lines: lines.map((line) => ({
      id: line.id,
      accountId: line.account_id,
      currency: line.currency,
      amountMinor: line.amount_minor,
      memo: line.memo,
      createdAt: line.created_at.toISOString(),
    })),
  };
}

function parseLines(rawLines: unknown): NormalizedLine[] {
  if (!Array.isArray(rawLines) || rawLines.length < 2 || rawLines.length > 200) {
    throw new ApiError(400, 'invalid_journal_lines');
  }
  const normalized: NormalizedLine[] = [];
  const totals = new Map<string, { count: number; sum: bigint }>();

  for (const item of rawLines) {
    if (!isPlainObject(item)) throw new ApiError(400, 'invalid_journal_lines');
    const accountId = parseUuidParam(item.accountId, 'invalid_account_id');
    const currency = parseCurrency(item.currency);
    let amountMinor: string;
    try {
      amountMinor = parseMinorUnits(item.amountMinor);
    } catch {
      throw new ApiError(400, 'invalid_amount');
    }
    const memo = parseOptionalText(item.memo, 240, 'invalid_memo');
    normalized.push({ accountId, currency, amountMinor, memo });

    const prev = totals.get(currency) ?? { count: 0, sum: BigInt(0) };
    totals.set(currency, { count: prev.count + 1, sum: prev.sum + BigInt(amountMinor) });
  }

  for (const stats of totals.values()) {
    if (stats.count < 2 || stats.sum !== BigInt(0)) {
      throw new ApiError(422, 'unbalanced_journal_entry');
    }
  }
  return normalized;
}

function computeJournalFingerprint(
  entryDate: string,
  description: string,
  sourceIntakeId: string | null,
  lines: NormalizedLine[]
): string {
  const sorted = [...lines]
    .map((l) => `${l.accountId}|${l.currency}|${l.amountMinor}|${l.memo ?? ''}`)
    .sort();
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ entryDate, description, sourceIntakeId, lines: sorted }))
    .digest('hex');
}

async function lockIdempotencyKey(client: PoolClient, tenantId: string, key: string): Promise<void> {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1 || ':idem:' || $2, 0))",
    [tenantId, key]
  );
}

async function loadLinesForEntry(client: PoolClient, tenantId: string, entryId: string): Promise<JournalLineRow[]> {
  const { rows } = await client.query<JournalLineRow>(
    `SELECT ${LINE_SELECT} FROM journal_lines WHERE tenant_id = $1 AND entry_id = $2 ORDER BY created_at ASC, id ASC`,
    [tenantId, entryId]
  );
  return rows;
}

const router = Router();

router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const limit = parseLimit(req.query.limit, 50, 100);
    const fromDateRaw = getQueryString(req.query.fromDate);
    const toDateRaw = getQueryString(req.query.toDate);
    const statusRaw = getQueryString(req.query.status);

    const fromDate = fromDateRaw ? parseIsoDate(fromDateRaw, 'invalid_from_date') : null;
    const toDate = toDateRaw ? parseIsoDate(toDateRaw, 'invalid_to_date') : null;
    if (statusRaw && statusRaw !== 'posted' && statusRaw !== 'void_reversal') {
      throw new ApiError(400, 'invalid_status');
    }

    const { tenantId } = req.authContext;
    const data = await withTenantTx(tenantId, async (client) => {
      const entryRes = await client.query<JournalEntryRow>(
        `SELECT ${ENTRY_SELECT}
         FROM journal_entries
         WHERE tenant_id = $1
           AND ($2::date IS NULL OR entry_date >= $2::date)
           AND ($3::date IS NULL OR entry_date <= $3::date)
           AND ($4::text IS NULL OR status = $4::text)
         ORDER BY entry_date DESC, created_at DESC, id DESC
         LIMIT $5`,
        [tenantId, fromDate, toDate, statusRaw ?? null, limit]
      );
      if (entryRes.rows.length === 0) return [];

      const entryIds = entryRes.rows.map((e) => e.id);
      const lineRes = await client.query<JournalLineRow>(
        `SELECT ${LINE_SELECT}
         FROM journal_lines
         WHERE tenant_id = $1 AND entry_id = ANY($2::uuid[])
         ORDER BY created_at ASC, id ASC`,
        [tenantId, entryIds]
      );

      const byEntry = new Map<string, JournalLineRow[]>();
      for (const line of lineRes.rows) {
        const list = byEntry.get(line.entry_id) ?? [];
        list.push(line);
        byEntry.set(line.entry_id, list);
      }

      return entryRes.rows.map((entry) => mapEntry(entry, byEntry.get(entry.id) ?? []));
    });

    res.json({ entries: data });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    log('error', 'journals_list_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.get('/:id', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const entryId = parseUuidParam(req.params.id, 'invalid_entry_id');
    const { tenantId } = req.authContext;

    const result = await withTenantTx(tenantId, async (client) => {
      const entryRes = await client.query<JournalEntryRow>(
        `SELECT ${ENTRY_SELECT} FROM journal_entries WHERE tenant_id = $1 AND id = $2`,
        [tenantId, entryId]
      );
      const entry = entryRes.rows[0];
      if (!entry) return null;
      const lines = await loadLinesForEntry(client, tenantId, entryId);
      return mapEntry(entry, lines);
    });

    if (!result) {
      res.status(404).json({ error: 'entry_not_found' });
      return;
    }
    res.json({ entry: result });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    log('error', 'journal_get_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/', checkOrigin, authMiddleware, requireRole(['owner', 'accountant']), async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    if (!isPlainObject(req.body)) throw new ApiError(400, 'invalid_request');
    const entryDate = parseIsoDate(req.body.entryDate, 'invalid_entry_date');
    const description = parseText(req.body.description, 400, 'invalid_description');
    const sourceIntakeId = parseOptionalText(req.body.sourceIntakeId, 128, 'invalid_source_intake_id');
    const idempotencyKey = extractIdempotencyKey(req, req.body.idempotencyKey);
    const lines = parseLines(req.body.lines);
    const reqFingerprint = computeJournalFingerprint(entryDate, description, sourceIntakeId, lines);

    const { tenantId, email } = req.authContext;
    const outcome = await withTenantTx(tenantId, async (client) => {
      if (idempotencyKey) {
        await lockIdempotencyKey(client, tenantId, idempotencyKey);
        const existingRes = await client.query<JournalEntryRow>(
          `SELECT ${ENTRY_SELECT} FROM journal_entries WHERE tenant_id = $1 AND idempotency_key = $2`,
          [tenantId, idempotencyKey]
        );
        const existing = existingRes.rows[0];
        if (existing) {
          const existingLines = await loadLinesForEntry(client, tenantId, existing.id);
          const existingFingerprint = computeJournalFingerprint(
            existing.entry_date,
            existing.description,
            existing.source_intake_id,
            existingLines.map((l) => ({
              accountId: l.account_id,
              currency: l.currency,
              amountMinor: l.amount_minor,
              memo: l.memo,
            }))
          );
          if (existing.status !== 'posted' || existingFingerprint !== reqFingerprint) {
            throw new ApiError(409, 'idempotency_key_conflict');
          }
          return { replayed: true, entry: mapEntry(existing, existingLines) };
        }
      }

      const uniqueAccountIds = [...new Set(lines.map((l) => l.accountId))];
      const acctRes = await client.query<AccountCheckRow>(
        `SELECT id, currency, is_active FROM accounts WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
        [tenantId, uniqueAccountIds]
      );
      const acctMap = new Map(acctRes.rows.map((a) => [a.id, a]));
      for (const line of lines) {
        const acct = acctMap.get(line.accountId);
        if (!acct) throw new ApiError(400, 'account_not_found');
        if (!acct.is_active) throw new ApiError(422, 'account_inactive');
        if (acct.currency !== line.currency) throw new ApiError(422, 'account_currency_mismatch');
      }

      await client.query('SET CONSTRAINTS ALL DEFERRED');
      const entryId = crypto.randomUUID();
      const entryRes = await client.query<JournalEntryRow>(
        `INSERT INTO journal_entries (id, tenant_id, entry_date, description, source_intake_id, idempotency_key, status, created_by)
         VALUES ($1, $2, $3::date, $4, $5, $6, 'posted', $7)
         RETURNING ${ENTRY_SELECT}`,
        [entryId, tenantId, entryDate, description, sourceIntakeId, idempotencyKey, email]
      );
      const entry = entryRes.rows[0];
      if (!entry) throw new Error('journal_insert_failed');

      const insertedLines: JournalLineRow[] = [];
      for (const line of lines) {
        const lr = await client.query<JournalLineRow>(
          `INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor, memo)
           VALUES ($1, $2, $3, $4, $5::bigint, $6)
           RETURNING ${LINE_SELECT}`,
          [tenantId, entryId, line.accountId, line.currency, line.amountMinor, line.memo]
        );
        const row = lr.rows[0];
        if (!row) throw new Error('journal_line_insert_failed');
        insertedLines.push(row);
      }

      await client.query('SET CONSTRAINTS ALL IMMEDIATE');

      await insertAuditEvent(client, {
        tenantId,
        actor: email,
        action: 'journal.posted',
        entityType: 'journal_entry',
        entityId: entry.id,
        payload: {
          entryDate: entry.entry_date,
          lineCount: insertedLines.length,
          idempotencyKey,
          sourceIntakeId,
        },
      });
      await insertOutboxEvent(client, {
        tenantId,
        aggregateType: 'journal_entry',
        aggregateId: entry.id,
        eventType: 'journal.posted',
        payload: {
          entryDate: entry.entry_date,
          description: entry.description,
          status: entry.status,
          lineCount: insertedLines.length,
          lines: insertedLines.map((l) => ({
            accountId: l.account_id,
            currency: l.currency,
            amountMinor: l.amount_minor,
          })),
        },
      });

      return { replayed: false, entry: mapEntry(entry, insertedLines) };
    });

    if (!outcome.replayed) kickOutboxDispatch();
    res.status(outcome.replayed ? 200 : 201).json({ entry: outcome.entry, replayed: outcome.replayed });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    const code = getPgErrorCode(err);
    const msg = getPgErrorMessage(err);
    if (msg.includes('fiscal_period_closed_or_missing')) {
      res.status(422).json({ error: 'fiscal_period_closed_or_missing' });
      return;
    }
    if (msg.includes('unbalanced_journal_entry')) {
      res.status(422).json({ error: 'unbalanced_journal_entry' });
      return;
    }
    if (code === '23505') {
      res.status(409).json({ error: 'idempotency_key_conflict' });
      return;
    }
    if (code === '23503') {
      res.status(422).json({ error: 'invalid_account_reference' });
      return;
    }
    log('error', 'journal_post_failed', { code });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/:id/reverse', checkOrigin, authMiddleware, requireRole(['owner', 'accountant']), async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const originalId = parseUuidParam(req.params.id, 'invalid_entry_id');
    if (!isPlainObject(req.body)) throw new ApiError(400, 'invalid_request');
    const entryDate = parseIsoDate(req.body.entryDate, 'invalid_entry_date');
    const descriptionOverride = parseOptionalText(req.body.description, 400, 'invalid_description');
    const idempotencyKey = extractIdempotencyKey(req, req.body.idempotencyKey);

    const { tenantId, email } = req.authContext;
    const outcome = await withTenantTx(tenantId, async (client) => {
      if (idempotencyKey) {
        await lockIdempotencyKey(client, tenantId, idempotencyKey);
        const existingIdemRes = await client.query<JournalEntryRow>(
          `SELECT ${ENTRY_SELECT} FROM journal_entries WHERE tenant_id = $1 AND idempotency_key = $2`,
          [tenantId, idempotencyKey]
        );
        const existingIdem = existingIdemRes.rows[0];
        if (existingIdem) {
          if (
            existingIdem.status !== 'void_reversal' ||
            existingIdem.reversal_of_entry_id !== originalId ||
            existingIdem.entry_date !== entryDate ||
            (descriptionOverride !== null && existingIdem.description !== descriptionOverride)
          ) {
            throw new ApiError(409, 'idempotency_key_conflict');
          }
          const lines = await loadLinesForEntry(client, tenantId, existingIdem.id);
          return { replayed: true, entry: mapEntry(existingIdem, lines) };
        }
      }

      const originalRes = await client.query<JournalEntryRow>(
        `SELECT ${ENTRY_SELECT} FROM journal_entries WHERE tenant_id = $1 AND id = $2`,
        [tenantId, originalId]
      );
      const original = originalRes.rows[0];
      if (!original) throw new ApiError(404, 'entry_not_found');
      if (original.status === 'void_reversal') {
        throw new ApiError(409, 'cannot_reverse_reversal');
      }

      const priorRevRes = await client.query<{ id: string }>(
        `SELECT id FROM journal_entries WHERE tenant_id = $1 AND reversal_of_entry_id = $2 LIMIT 1`,
        [tenantId, originalId]
      );
      if (priorRevRes.rows[0]) {
        throw new ApiError(409, 'already_reversed');
      }

      const origLines = await loadLinesForEntry(client, tenantId, originalId);
      const reversalDescription = descriptionOverride ?? `Reversal of ${originalId}`;

      await client.query('SET CONSTRAINTS ALL DEFERRED');
      const reversalId = crypto.randomUUID();
      const revRes = await client.query<JournalEntryRow>(
        `INSERT INTO journal_entries (id, tenant_id, entry_date, description, idempotency_key, status, reversal_of_entry_id, created_by)
         VALUES ($1, $2, $3::date, $4, $5, 'void_reversal', $6, $7)
         RETURNING ${ENTRY_SELECT}`,
        [reversalId, tenantId, entryDate, reversalDescription, idempotencyKey, originalId, email]
      );
      const reversal = revRes.rows[0];
      if (!reversal) throw new Error('reversal_insert_failed');

      const insertedLines: JournalLineRow[] = [];
      for (const line of origLines) {
        const amt = BigInt(line.amount_minor);
        if (amt === MIN_BIGINT) throw new ApiError(422, 'amount_overflow_on_reversal');
        const negated = -amt;
        if (negated > MAX_BIGINT || negated < MIN_BIGINT) {
          throw new ApiError(422, 'amount_overflow_on_reversal');
        }
        const lr = await client.query<JournalLineRow>(
          `INSERT INTO journal_lines (tenant_id, entry_id, account_id, currency, amount_minor, memo)
           VALUES ($1, $2, $3, $4, $5::bigint, $6)
           RETURNING ${LINE_SELECT}`,
          [tenantId, reversalId, line.account_id, line.currency, negated.toString(), line.memo]
        );
        const row = lr.rows[0];
        if (!row) throw new Error('reversal_line_insert_failed');
        insertedLines.push(row);
      }

      await client.query('SET CONSTRAINTS ALL IMMEDIATE');

      await insertAuditEvent(client, {
        tenantId,
        actor: email,
        action: 'journal.reversed',
        entityType: 'journal_entry',
        entityId: reversal.id,
        payload: {
          reversalOfEntryId: originalId,
          entryDate: reversal.entry_date,
          lineCount: insertedLines.length,
          idempotencyKey,
        },
      });
      await insertOutboxEvent(client, {
        tenantId,
        aggregateType: 'journal_entry',
        aggregateId: reversal.id,
        eventType: 'journal.reversed',
        payload: {
          reversalOfEntryId: originalId,
          entryDate: reversal.entry_date,
          status: reversal.status,
          lineCount: insertedLines.length,
          lines: insertedLines.map((l) => ({
            accountId: l.account_id,
            currency: l.currency,
            amountMinor: l.amount_minor,
          })),
        },
      });

      return { replayed: false, entry: mapEntry(reversal, insertedLines) };
    });

    if (!outcome.replayed) kickOutboxDispatch();
    res.status(outcome.replayed ? 200 : 201).json({ entry: outcome.entry, replayed: outcome.replayed });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    const code = getPgErrorCode(err);
    const msg = getPgErrorMessage(err);
    if (msg.includes('fiscal_period_closed_or_missing')) {
      res.status(422).json({ error: 'fiscal_period_closed_or_missing' });
      return;
    }
    if (code === '23505') {
      res.status(409).json({ error: 'already_reversed' });
      return;
    }
    log('error', 'journal_reverse_failed', { code });
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;