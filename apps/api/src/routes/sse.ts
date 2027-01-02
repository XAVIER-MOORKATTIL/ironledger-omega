import { Router, type Request, type Response } from 'express';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware } from '../middleware/auth.js';
import { log } from '../logger.js';

interface AuditEventRow {
  seq: string;
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  payload: unknown;
  created_at: Date;
}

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
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const lastEventIdHeader = req.headers['last-event-id'] ?? req.query.lastEventId;
  let cursorSeq =
    typeof lastEventIdHeader === 'string' && /^\d{1,19}$/.test(lastEventIdHeader)
      ? BigInt(lastEventIdHeader)
      : BigInt(0);
  let closed = false;
  let polling = false;

  const writeEvents = (rows: AuditEventRow[]) => {
    for (const row of rows) {
      if (closed || res.writableEnded) return;
      const seqVal = BigInt(row.seq);
      if (seqVal <= cursorSeq) continue;
      res.write(`id: ${row.seq}\nevent: audit\ndata: ${JSON.stringify(row)}\n\n`);
      cursorSeq = seqVal;
    }
  };

  const fetchSinceCursor = async () => {
    return withTenantTx(user.tenantId, async (client) => {
      const { rows } = await client.query<AuditEventRow>(
        'SELECT seq, actor, action, entity_type, entity_id, payload, created_at FROM audit_events WHERE tenant_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT 100',
        [user.tenantId, cursorSeq.toString()]
      );
      return rows;
    });
  };

  try {
    const initialRows = await fetchSinceCursor();
    writeEvents(initialRows);
  } catch (err) {
    log('error', 'sse_replay_failed', { error: err instanceof Error ? err.message : String(err) });
  }

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(': heartbeat\n\n');
    }
  }, 15000);

  const pollInterval = setInterval(() => {
    if (closed || polling) return;
    polling = true;
    void fetchSinceCursor()
      .then((rows) => {
        if (!closed) writeEvents(rows);
      })
      .catch(() => {
        // ignore transient poll error; cursor stays put for next retry
      })
      .finally(() => {
        polling = false;
      });
  }, 5000);

  req.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    clearInterval(pollInterval);
    if (!res.writableEnded) res.end();
  });
});

export default router;