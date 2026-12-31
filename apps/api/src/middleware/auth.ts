import type { Request, Response, NextFunction } from 'express';
import { withDbClient } from '../db/pg.js';
import { hashToken } from '../lib/security.js';
import { log } from '../logger.js';

export type UserRole = 'owner' | 'accountant' | 'auditor';

export interface AuthContext {
  sessionId: string;
  tenantId: string;
  userId: string;
  email: string;
  role: UserRole;
}

interface SessionRow {
  session_id: string;
  tenant_id: string;
  user_id: string;
  email: string;
  role: UserRole;
  expires_at: Date;
}

declare global {
  namespace Express {
    interface Request {
      authContext?: AuthContext;
    }
  }
}

const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function getCookie(req: Request, name: string): string | undefined {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const sid = getCookie(req, 'ironledger_sid');
  if (!sid || !SESSION_TOKEN_RE.test(sid)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  try {
    const hash = hashToken(sid);
    const session = await withDbClient(async (client) => {
      const { rows } = await client.query<SessionRow>('SELECT * FROM resolve_session($1)', [hash]);
      return rows[0] ?? null;
    });

    if (!session) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    req.authContext = {
      sessionId: session.session_id,
      tenantId: session.tenant_id,
      userId: session.user_id,
      email: session.email,
      role: session.role,
    };
    next();
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
    log('error', 'auth_session_lookup_failed', { code });
    res.status(500).json({ error: 'internal_error' });
  }
}

export async function optionalAuthMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> { const sid = getCookie(req, 'ironledger_sid'); if (!sid || !SESSION_TOKEN_RE.test(sid)) { next(); return; } try { const hash = hashToken(sid); const session = await withDbClient(async (client) => { const { rows } = await client.query<SessionRow>('SELECT * FROM resolve_session($1)', [hash]); return rows[0] ?? null; }); if (session) { req.authContext = { sessionId: session.session_id, tenantId: session.tenant_id, userId: session.user_id, email: session.email, role: session.role }; } next(); } catch (err) { const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : undefined; log('error', 'auth_optional_session_lookup_failed', { code }); res.status(500).json({ error: 'internal_error' }); } }

export function requireRole(allowed: ReadonlyArray<UserRole>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.authContext || !allowed.includes(req.authContext.role)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    next();
  };
}