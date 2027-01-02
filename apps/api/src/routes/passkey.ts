import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticatorTransportFuture,
} from '@simplewebauthn/server';
import { withDbClient, withTenantTx } from '../db/pg.js';
import {
  generateSessionToken,
  setSessionCookie,
  parseSlug,
  parseEmail,
} from '../lib/security.js';
import { checkOrigin } from '../lib/http.js';
import { authMiddleware } from '../middleware/auth.js';
import { log } from '../logger.js';

const router = Router();

function getRpId(): string {
  const origin = process.env.APP_ORIGIN || 'http://localhost:10000';
  try {
    return new URL(origin).hostname;
  } catch {
    return 'localhost';
  }
}

function getOrigin(): string {
  return process.env.APP_ORIGIN || 'http://localhost:10000';
}

router.post('/register/options', checkOrigin, authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const authContext = req.authContext;
    if (!authContext) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const rpId = getRpId();
    const options = await generateRegistrationOptions({
      rpName: 'IronLedger',
      rpID: rpId,
      userID: new TextEncoder().encode(authContext.userId),
      userName: authContext.email,
      timeout: 60000,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    });
    const challengeId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await withTenantTx(authContext.tenantId, async (client) => {
      await client.query(
        'INSERT INTO webauthn_challenges (id, tenant_id, user_id, challenge, type, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [challengeId, authContext.tenantId, authContext.userId, options.challenge, 'register', expiresAt]
      );
    });
    res.json({ options, challengeId });
  } catch (err) {
    log('error', 'passkey_register_options_failed', { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

interface UserAuthRow {
  id: string;
  email: string;
  role: string;
}

interface CredentialRow {
  credential_id: string;
  public_key: Buffer;
  counter: string;
  transports: AuthenticatorTransportFuture[] | null;
}

router.post('/login/options', checkOrigin, async (req: Request, res: Response): Promise<void> => {
  try {
    let slug: string;
    let email: string;
    try {
      slug = parseSlug(req.body?.tenantSlug);
      email = parseEmail(req.body?.email);
    } catch {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const tenant = await withDbClient(async (client) => {
      const { rows } = await client.query<{ tenant_id: string; slug: string; name: string }>('SELECT * FROM resolve_tenant_by_slug($1)', [slug]);
      return rows[0] ?? null;
    });
    if (!tenant) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const user = await withTenantTx(tenant.tenant_id, async (client) => {
      const { rows } = await client.query<UserAuthRow>('SELECT id, email, role FROM users WHERE tenant_id = $1 AND email = $2 AND is_active = true', [tenant.tenant_id, email]);
      return rows[0] ?? null;
    });
    if (!user) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const creds = await withTenantTx(tenant.tenant_id, async (client) => {
      const { rows } = await client.query<{ credential_id: string; transports: AuthenticatorTransportFuture[] | null }>(
        'SELECT credential_id, transports FROM webauthn_credentials WHERE tenant_id = $1 AND user_id = $2',
        [tenant.tenant_id, user.id]
      );
      return rows;
    });
    const options = await generateAuthenticationOptions({
      rpID: getRpId(),
      timeout: 60000,
      allowCredentials: creds.map((c) => ({
        id: c.credential_id,
        type: 'public-key',
        transports: c.transports ?? undefined,
      })),
      userVerification: 'preferred',
    });
    const challengeId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await withTenantTx(tenant.tenant_id, async (client) => {
      await client.query(
        'INSERT INTO webauthn_challenges (id, tenant_id, user_id, challenge, type, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [challengeId, tenant.tenant_id, user.id, options.challenge, 'login', expiresAt]
      );
    });
    res.json({ options, challengeId });
  } catch (err) {
    log('error', 'passkey_login_options_failed', { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});


router.post('/register/verify', checkOrigin, authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const authContext = req.authContext;
    const body = req.body;
    if (!authContext || !body || !body.credential || !body.challengeId) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const rpId = getRpId();
    const expectedOrigin = getOrigin();
    
    // Validate UUID format
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.challengeId)) {
      res.status(400).json({ error: 'invalid_challenge_format' });
      return;
    }

    const challengeRow = await withTenantTx(authContext.tenantId, async (client) => {
      const { rows } = await client.query<{ challenge: string; expires_at: Date; used: boolean }>(
        'SELECT challenge, expires_at, used FROM webauthn_challenges WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND type = $4',
        [body.challengeId, authContext.tenantId, authContext.userId, 'register']
      );
      return rows[0] ?? null;
    });
    if (!challengeRow || challengeRow.used || new Date() > new Date(challengeRow.expires_at)) {
      res.status(400).json({ error: 'invalid_challenge' });
      return;
    }
    const verification = await verifyRegistrationResponse({
      response: body.credential,
      expectedChallenge: challengeRow.challenge,
      expectedOrigin,
      expectedRPID: rpId,
      requireUserVerification: false,
    });
    if (!verification.verified || !verification.registrationInfo) {
      res.status(400).json({ error: 'verification_failed' });
      return;
    }
    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    const credId = credential.id;
    const credentialPublicKeyBuffer = Buffer.from(credential.publicKey);
    const transports = Array.isArray(body.credential.response?.transports) ? body.credential.response.transports : null;

    const result = await withTenantTx(authContext.tenantId, async (client) => {
      const { rowCount } = await client.query(
        'UPDATE webauthn_challenges SET used = true WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND type = $4 AND used = false AND expires_at > now()',
        [body.challengeId, authContext.tenantId, authContext.userId, 'register']
      );
      if (rowCount === 0) return 'invalid_challenge';
      
      const insertResult = await client.query(
        `INSERT INTO webauthn_credentials (tenant_id, user_id, credential_id, public_key, counter, device_type, backed_up, transports)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (credential_id) DO NOTHING`,
        [authContext.tenantId, authContext.userId, credId, credentialPublicKeyBuffer, credential.counter, credentialDeviceType, credentialBackedUp, transports]
      );
      if (insertResult.rowCount === 0) return 'already_exists';
      return 'success';
    });

    if (result === 'invalid_challenge') {
      res.status(400).json({ error: 'invalid_challenge' });
      return;
    } else if (result === 'already_exists') {
      res.status(409).json({ error: 'credential_already_exists' });
      return;
    }
    
    res.json({ verified: true });
  } catch (err) {
    log('error', 'passkey_register_verify_failed', { error: err instanceof Error ? err.message : String(err) });
    res.status(400).json({ error: 'verification_failed' });
  }
});

router.post('/login/verify', checkOrigin, async (req: Request, res: Response): Promise<void> => {
  try {
    const { challengeId, credential } = req.body;
    if (!challengeId || typeof challengeId !== 'string' || !credential) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    
    // Validate UUID format
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(challengeId)) {
        res.status(400).json({ error: 'invalid_request' });
        return;
    }

    const challengeRow = await withDbClient(async (client) => {
        const { rows } = await client.query<{ tenant_id: string; user_id: string; challenge: string }>(
        'SELECT tenant_id, user_id, challenge FROM consume_login_challenge($1)',
        [challengeId]
      );
      return rows[0] ?? null;
    });

    if (!challengeRow) {
      res.status(400).json({ error: 'invalid_challenge' });
      return;
    }
    
    const tenantId = challengeRow.tenant_id;
    const userId = challengeRow.user_id;

    const credId = credential.id;

    const dbCred = await withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query<CredentialRow>(
        'SELECT credential_id, public_key, counter, transports FROM webauthn_credentials WHERE tenant_id = $1 AND user_id = $2 AND credential_id = $3',
        [tenantId, userId, credId]
      );
      return rows[0] ?? null;
    });
    
    if (!dbCred) {
      res.status(400).json({ error: 'credential_not_found' });
      return;
    }
    
    const storedCounter = Number(dbCred.counter);
    const verification = await verifyAuthenticationResponse({
      response: credential,
      expectedChallenge: challengeRow.challenge,
      expectedOrigin: getOrigin(),
      expectedRPID: getRpId(),
      credential: {
        id: dbCred.credential_id,
        publicKey: new Uint8Array(dbCred.public_key),
        counter: storedCounter,
        transports: dbCred.transports ?? undefined,
      },
      requireUserVerification: false,
    });
    if (!verification.verified) {
      res.status(400).json({ error: 'verification_failed' });
      return;
    }

    const { newCounter } = verification.authenticationInfo;
    if (storedCounter > 0 && newCounter <= storedCounter) {
      res.status(400).json({ error: 'counter_replay_detected' });
      return;
    }

    await withTenantTx(tenantId, async (client) => {
      await client.query('UPDATE webauthn_credentials SET counter = $1, last_used_at = now() WHERE tenant_id = $2 AND user_id = $3 AND credential_id = $4', [newCounter, tenantId, userId, credId]);
    });
    
    const userRow = await withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query<UserAuthRow>('SELECT id, email, role FROM users WHERE id = $1 AND tenant_id = $2 AND is_active = true', [userId, tenantId]);
      return rows[0];
    });

    if (!userRow) {
       res.status(403).json({ error: 'user_inactive' });
       return;
    }
    const sessionId = crypto.randomUUID();
    const { raw, hash: tokenHash } = generateSessionToken();
    await withTenantTx(tenantId, async (client) => {
      await client.query(
        "INSERT INTO sessions (id, tenant_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '24 hours')",
        [sessionId, tenantId, userId, tokenHash]
      );
    });
    setSessionCookie(res, raw);
    res.json({ user: { id: userId, email: userRow.email, role: userRow.role } });
  } catch (err) {
    log('error', 'passkey_login_verify_failed', { error: err instanceof Error ? err.name : 'UnknownError' });
    res.status(400).json({ error: 'verification_failed' });
  }
});

export default router;
