import { Router, type Request, type Response, type NextFunction } from 'express';
import type { PoolClient } from 'pg';
import crypto from 'node:crypto';
import { withDbClient, withTenantTx } from '../db/pg.js';
import {
  hashPassword,
  verifyPassword,
  verifyDummyPassword,
  generateSessionToken,
  setSessionCookie,
  clearSessionCookie,
  parseSlug,
  parseEmail,
  parsePassword,
  parseLoginPassword,
  parseNonEmptyString,
} from '../lib/security.js';
import { checkOrigin } from '../lib/http.js';
import { authMiddleware, optionalAuthMiddleware, type UserRole } from '../middleware/auth.js';
import { log } from '../logger.js';

interface TenantLookupRow {
  tenant_id: string;
  slug: string;
  name: string;
}

interface UserAuthRow {
  id: string;
  role: UserRole;
  password_hash: string;
}

interface AuditParams {
  tenantId: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
}

const VALIDATION_ERRORS = new Set([
  'invalid_input',
  'invalid_slug',
  'invalid_email',
  'invalid_password',
  'invalid_amount',
]);
const ZERO_HASH = '0'.repeat(64);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getPgErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isValidationError(err: unknown): boolean {
  return err instanceof Error && VALIDATION_ERRORS.has(err.message);
}

async function insertAuditEvent(client: PoolClient, params: AuditParams): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (tenant_id, seq, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash)
     VALUES ($1, 0, $2, $3, $4, $5, $6::jsonb, $7, 'pending')`,
    [
      params.tenantId,
      params.actor,
      params.action,
      params.entityType,
      params.entityId,
      JSON.stringify(params.payload),
      ZERO_HASH,
    ]
  );
}

const router = Router();

router.post('/register', checkOrigin, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const slug = parseSlug(req.body.tenantSlug);
    const name = parseNonEmptyString(req.body.tenantName, 160);
    const emailAddr = parseEmail(req.body.email);
    const pwd = parsePassword(req.body.password);

    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const passwordHash = await hashPassword(pwd);
    const { raw, hash: tokenHash } = generateSessionToken();

    await withTenantTx(tenantId, async (client) => {
      await client.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [tenantId, slug, name]);
      await client.query(
        'INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4, $5)',
        [userId, tenantId, emailAddr, passwordHash, 'owner']
      );
      await client.query(
        "INSERT INTO sessions (id, tenant_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '24 hours')",
        [sessionId, tenantId, userId, tokenHash]
      );
      await insertAuditEvent(client, {
        tenantId,
        actor: emailAddr,
        action: 'tenant.registered',
        entityType: 'tenant',
        entityId: tenantId,
        payload: { userId, role: 'owner' },
      });
    });

    setSessionCookie(res, raw);
    res.status(201).json({
      tenant: { id: tenantId, slug, name },
      user: { id: userId, email: emailAddr, role: 'owner' },
    });
  } catch (err) {
    if (getPgErrorCode(err) === '23505') {
      res.status(409).json({ error: 'already_exists' });
      return;
    }
    if (isValidationError(err)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    log('error', 'auth_register_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/login', checkOrigin, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const slug = parseSlug(req.body.tenantSlug);
    const emailAddr = parseEmail(req.body.email);

    let pwd: string;
    try {
      pwd = parseLoginPassword(req.body.password);
    } catch {
      res.status(401).json({ error: 'invalid_credentials' });
      return;
    }

    const tenant = await withDbClient(async (client) => {
      const { rows } = await client.query<TenantLookupRow>('SELECT * FROM resolve_tenant_by_slug($1)', [slug]);
      return rows[0] ?? null;
    });

    if (!tenant) {
      await verifyDummyPassword(pwd);
      res.status(401).json({ error: 'invalid_credentials' });
      return;
    }

    const userRow = await withTenantTx(tenant.tenant_id, async (client) => {
      const { rows } = await client.query<UserAuthRow>(
        'SELECT id, role, password_hash FROM users WHERE tenant_id = $1 AND email = $2 AND is_active = true',
        [tenant.tenant_id, emailAddr]
      );
      return rows[0] ?? null;
    });

    if (!userRow) {
      await verifyDummyPassword(pwd);
      res.status(401).json({ error: 'invalid_credentials' });
      return;
    }

    const ok = await verifyPassword(pwd, userRow.password_hash);
    if (!ok) {
      res.status(401).json({ error: 'invalid_credentials' });
      return;
    }

    const sessionId = crypto.randomUUID();
    const { raw, hash: tokenHash } = generateSessionToken();

    await withTenantTx(tenant.tenant_id, async (client) => {
      await client.query(
        "INSERT INTO sessions (id, tenant_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '24 hours')",
        [sessionId, tenant.tenant_id, userRow.id, tokenHash]
      );
      await insertAuditEvent(client, {
        tenantId: tenant.tenant_id,
        actor: emailAddr,
        action: 'auth.login',
        entityType: 'session',
        entityId: sessionId,
        payload: { userId: userRow.id, role: userRow.role },
      });
    });

    setSessionCookie(res, raw);
    res.status(200).json({
      tenant: { id: tenant.tenant_id, slug: tenant.slug, name: tenant.name },
      user: { id: userRow.id, email: emailAddr, role: userRow.role },
    });
  } catch (err) {
    if (isValidationError(err)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    log('error', 'auth_login_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/logout', checkOrigin, authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const { sessionId, tenantId, userId, email } = req.authContext;
    await withTenantTx(tenantId, async (client) => {
      await client.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND tenant_id = $2', [sessionId, tenantId]);
      await insertAuditEvent(client, {
        tenantId,
        actor: email,
        action: 'auth.logout',
        entityType: 'session',
        entityId: sessionId,
        payload: { userId },
      });
    });
    clearSessionCookie(res);
    res.status(200).json({ ok: true });
  } catch (err) {
    log('error', 'auth_logout_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

router.get('/session', optionalAuthMiddleware, (req: Request, res: Response): void => { res.set('Cache-Control', 'no-store'); if (!req.authContext) { res.json({ authenticated: false }); return; } const { tenantId, userId, email, role } = req.authContext; res.json({ authenticated: true, session: { tenantId, userId, email, role } }); });

router.get('/me', authMiddleware, (req: Request, res: Response): void => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const { tenantId, userId, email, role } = req.authContext;
  res.json({ tenantId, userId, email, role });
});

export default router;