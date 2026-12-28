import { Router, type Request, type Response } from 'express';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import {
  ApiError,
  checkOrigin,
  getPgErrorCode,
  insertAuditEvent,
  insertOutboxEvent,
  isPlainObject,
  parseAccountCode,
  parseAccountType,
  parseCurrency,
  parseText,
  parseUuidParam,
  type AccountType,
} from '../lib/http.js';
import { kickOutboxDispatch } from '../services/outboxDispatcher.js';
import { log } from '../logger.js';

interface AccountRow {
  id: string;
  code: string;
  name: string;
  account_type: AccountType;
  currency: string;
  is_active: boolean;
  created_at: Date;
}

function mapAccount(row: AccountRow) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    accountType: row.account_type,
    currency: row.currency,
    isActive: row.is_active,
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
      const result = await client.query<AccountRow>(
        `SELECT id, code, name, account_type, currency, is_active, created_at
         FROM accounts
         WHERE tenant_id = $1
         ORDER BY currency ASC, code ASC`,
        [tenantId]
      );
      return result.rows;
    });
    res.json({ accounts: rows.map(mapAccount) });
  } catch (err) {
    log('error', 'accounts_list_failed', { code: getPgErrorCode(err) });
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
    const code = parseAccountCode(req.body.code);
    const name = parseText(req.body.name, 160, 'invalid_account_name');
    const accountType = parseAccountType(req.body.accountType);
    const currency = parseCurrency(req.body.currency);

    const { tenantId, email } = req.authContext;
    const created = await withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query<AccountRow>(
        `INSERT INTO accounts (tenant_id, code, name, account_type, currency)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, code, name, account_type, currency, is_active, created_at`,
        [tenantId, code, name, accountType, currency]
      );
      const account = rows[0];
      if (!account) throw new Error('account_insert_failed');

      await insertAuditEvent(client, {
        tenantId,
        actor: email,
        action: 'account.created',
        entityType: 'account',
        entityId: account.id,
        payload: { code: account.code, name: account.name, accountType: account.account_type, currency: account.currency },
      });
      await insertOutboxEvent(client, {
        tenantId,
        aggregateType: 'account',
        aggregateId: account.id,
        eventType: 'account.created',
        payload: { code: account.code, name: account.name, accountType: account.account_type, currency: account.currency },
      });
      return account;
    });

    kickOutboxDispatch();
    res.status(201).json({ account: mapAccount(created) });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    if (getPgErrorCode(err) === '23505') {
      res.status(409).json({ error: 'account_code_exists' });
      return;
    }
    log('error', 'account_create_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.patch('/:id', checkOrigin, authMiddleware, requireRole(['owner', 'accountant']), async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const accountId = parseUuidParam(req.params.id, 'invalid_account_id');
    if (!isPlainObject(req.body)) throw new ApiError(400, 'invalid_request');
    const nextName = req.body.name !== undefined ? parseText(req.body.name, 160, 'invalid_account_name') : undefined;
    const nextActive = req.body.isActive;
    if (nextActive !== undefined && typeof nextActive !== 'boolean') {
      throw new ApiError(400, 'invalid_is_active');
    }
    if (nextName === undefined && nextActive === undefined) {
      throw new ApiError(400, 'no_updates_provided');
    }

    const { tenantId, email } = req.authContext;
    const updated = await withTenantTx(tenantId, async (client) => {
      const existingRes = await client.query<AccountRow>(
        `SELECT id, code, name, account_type, currency, is_active, created_at
         FROM accounts
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [tenantId, accountId]
      );
      const existing = existingRes.rows[0];
      if (!existing) throw new ApiError(404, 'account_not_found');

      const resolvedName = nextName ?? existing.name;
      const resolvedActive = typeof nextActive === 'boolean' ? nextActive : existing.is_active;

      const updateRes = await client.query<AccountRow>(
        `UPDATE accounts
         SET name = $3, is_active = $4
         WHERE tenant_id = $1 AND id = $2
         RETURNING id, code, name, account_type, currency, is_active, created_at`,
        [tenantId, accountId, resolvedName, resolvedActive]
      );
      const account = updateRes.rows[0];
      if (!account) throw new ApiError(404, 'account_not_found');

      await insertAuditEvent(client, {
        tenantId,
        actor: email,
        action: 'account.updated',
        entityType: 'account',
        entityId: account.id,
        payload: { name: account.name, isActive: account.is_active },
      });
      await insertOutboxEvent(client, {
        tenantId,
        aggregateType: 'account',
        aggregateId: account.id,
        eventType: 'account.updated',
        payload: { name: account.name, isActive: account.is_active },
      });
      return account;
    });

    kickOutboxDispatch();
    res.json({ account: mapAccount(updated) });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    log('error', 'account_update_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;