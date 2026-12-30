import { Router, type Request, type Response } from 'express';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { checkOrigin, parseLimit } from '../lib/http.js';
import { withTenantTx } from '../db/pg.js';
import { validateUrlAndResolveIp, encryptWebhookSecret, deliverWebhookWithBackoff } from '../services/webhookSender.js';
import { tenantRateLimit } from '../lib/rateLimit.js';
import crypto from 'node:crypto';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get('/', checkOrigin, authMiddleware, requireRole(['owner', 'accountant', 'auditor']), async (req: Request, res: Response) => {
    if (!req.authContext) { res.sendStatus(401); return; }
    try {
        const endpoints = await withTenantTx(req.authContext.tenantId, async (client) => {
            const r = await client.query('SELECT id, url, status, created_at, updated_at FROM webhook_endpoints WHERE tenant_id = $1', [req.authContext!.tenantId]);
            return r.rows;
        });
        res.json(endpoints);
    } catch { res.sendStatus(500); }
});

router.post('/', checkOrigin, authMiddleware, requireRole(['owner']), async (req: Request, res: Response) => {
    if (!req.authContext) { res.sendStatus(401); return; }
    const { url } = req.body;
    if (typeof url !== 'string') { res.status(400).json({ error: 'invalid_url' }); return; }
    
    try {
        const limit = await withTenantTx(req.authContext.tenantId, (client) => tenantRateLimit(client, 'webhook_create', 60, 60));
        if (!limit.allowed) {
            res.setHeader('Retry-After', String(Math.max(1, limit.retryAfter ?? 1)));
            res.status(429).json({ error: 'rate_limit_exceeded', retryAfter: Math.max(1, limit.retryAfter ?? 1) });
            return;
        }

        try {
            await validateUrlAndResolveIp(url);
        } catch (e: any) {
            if (e instanceof Error && (e.message.startsWith('ssrf_') || e.message === 'ssrf_credentials_not_allowed')) {
                res.status(400).json({ error: e.message });
                return;
            }
            throw e;
        }

        const rawSecret = crypto.randomBytes(32).toString('hex');
        let encryptedSecret: string;
        try {
            encryptedSecret = encryptWebhookSecret(rawSecret);
        } catch (err: any) {
            if (err.message === 'webhook_encryption_not_configured') {
                res.status(503).json({ error: 'webhook_encryption_not_configured' });
                return;
            }
            throw err;
        }

        const result = await withTenantTx(req.authContext.tenantId, async (client) => {
            const r = await client.query(
                'INSERT INTO webhook_endpoints (tenant_id, url, secret_encrypted) VALUES ($1, $2, $3) RETURNING id, url, status, created_at',
                [req.authContext!.tenantId, url, encryptedSecret]
            );
            return r.rows[0];
        });
        res.status(201).json({ ...result, secret: rawSecret });
    } catch (e: any) {
        if (e instanceof Error && e.message.startsWith('ssrf_')) {
            res.status(400).json({ error: e.message });
        } else {
            res.sendStatus(500);
        }
    }
});

router.delete('/:id', checkOrigin, authMiddleware, requireRole(['owner']), async (req: Request, res: Response) => {
    if (!req.authContext) { res.sendStatus(401); return; }
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) { res.sendStatus(400); return; }
    
    try {
        await withTenantTx(req.authContext.tenantId, async (client) => {
            const result = await client.query('DELETE FROM webhook_endpoints WHERE id = $1 AND tenant_id = $2', [id, req.authContext!.tenantId]);
            if (result.rowCount === 0) res.sendStatus(404);
            else res.sendStatus(204);
        });
    } catch { res.sendStatus(500); }
});

router.get('/dlq', checkOrigin, authMiddleware, requireRole(['owner', 'accountant', 'auditor']), async (req: Request, res: Response) => {
    if (!req.authContext) { res.sendStatus(401); return; }
    try {
        const limit = parseLimit(req.query.limit, 50, 100);
        const dlq = await withTenantTx(req.authContext.tenantId, async (client) => {
            const r = await client.query(
                'SELECT id, endpoint_id, event_id, payload, last_error, attempts, replay_audit_meta, created_at FROM webhook_dlq WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2',
                [req.authContext!.tenantId, limit]
            );
            return r.rows;
        });
        res.json(dlq);
    } catch (e: any) {
        if (e.status) {
            res.status(e.status).json({ error: e.code });
        } else {
            res.sendStatus(500);
        }
    }
});

router.post('/:id/test', checkOrigin, authMiddleware, requireRole(['owner']), async (req: Request, res: Response) => {
    if (!req.authContext) { res.sendStatus(401); return; }
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) { res.sendStatus(400); return; }

    try {
        const limit = await withTenantTx(req.authContext.tenantId, (client) => tenantRateLimit(client, 'webhook_test', 20, 60));
        if (!limit.allowed) {
            res.setHeader('Retry-After', String(Math.max(1, limit.retryAfter ?? 1)));
            res.status(429).json({ error: 'rate_limit_exceeded', retryAfter: Math.max(1, limit.retryAfter ?? 1) });
            return;
        }

        const delivery = await deliverWebhookWithBackoff(
            req.authContext.tenantId,
            id,
            crypto.randomUUID(),
            { type: 'webhook.test', tenantId: req.authContext.tenantId, emittedAt: new Date().toISOString() }
        );

        if (delivery.notFound) {
            res.sendStatus(404);
            return;
        }
        if (delivery.circuitOpen) {
            res.status(409).json({ error: 'circuit_open' });
            return;
        }
        if (delivery.delivered) {
            res.status(200).json({ delivered: true, status: delivery.status, attempts: delivery.attempts });
            return;
        }
        res.status(502).json({ delivered: false, error: delivery.error, attempts: delivery.attempts });
    } catch {
        res.sendStatus(500);
    }
});

export default router;

