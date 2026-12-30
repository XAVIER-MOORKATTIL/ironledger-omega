import { Router, type Request, type Response } from 'express';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware } from '../middleware/auth.js';
import { log } from '../logger.js';

const router = Router();

router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  const user = req.authContext;
  if (!user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const lastEventIdHeader = req.headers['last-event-id'] || req.query.lastEventId;
  const lastSeq = typeof lastEventIdHeader === 'string' && /^\d{1,19}$/.test(lastEventIdHeader) ? BigInt(lastEventIdHeader) : BigInt(0);

  try {
    await withTenantTx(user.tenantId, async (client) => {
      const { rows } = await client.query<{ seq: string; actor: string; action: string; entity_type: string; entity_id: string; payload: any; created_at: Date }>(
        'SELECT seq, actor, action, entity_type, entity_id, payload, created_at FROM audit_events WHERE tenant_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT 100',
        [user.tenantId, lastSeq.toString()]
      );
      for (const row of rows) {
        res.write(`id: ${row.seq}\nevent: audit\ndata: ${JSON.stringify(row)}\n\n`);
      }
    });
  } catch (err) {
    log('error', 'sse_replay_failed', { error: err instanceof Error ? err.message : String(err) });
  }

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 15000);

  const pollInterval = setInterval(async () => {
    try {
      await withTenantTx(user.tenantId, async (client) => {
        const { rows } = await client.query<{ seq: string; actor: string; action: string; entity_type: string; entity_id: string; payload: any; created_at: Date }>(
          'SELECT seq, actor, action, entity_type, entity_id, payload, created_at FROM audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 5',
          [user.tenantId]
        );
        for (const row of rows.reverse()) {
          res.write(`id: ${row.seq}\nevent: audit\ndata: ${JSON.stringify(row)}\n\n`);
        }
      });
    } catch {
      // ignore poll error
    }
  }, 5000);

  req.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(pollInterval);
    res.end();
  });
});

export default router;