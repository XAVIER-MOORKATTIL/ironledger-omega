import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { checkOrigin } from '../lib/http.js';
import { WorkerBusyError, WorkerExecutionError, runWorker } from '../services/pyWorker.js';

const router = Router();

router.post('/report', checkOrigin, authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const payload = req.body;
    const result = await runWorker<Record<string, unknown>>('analytics_report', payload, 15_000);
    res.json(result);
  } catch (err) {
    if (err instanceof WorkerBusyError) {
      res.status(503).json({ error: 'worker_busy' });
      return;
    }
    if (err instanceof WorkerExecutionError) {
      res.status(err.isInputError ? 422 : 503).json({ error: err.code, detail: err.detail });
      return;
    }
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/dsa', checkOrigin, authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const payload = req.body;
    const result = await runWorker<Record<string, unknown>>('dsa_audit', payload, 15_000);
    res.json(result);
  } catch (err) {
    if (err instanceof WorkerBusyError) {
      res.status(503).json({ error: 'worker_busy' });
      return;
    }
    if (err instanceof WorkerExecutionError) {
      res.status(err.isInputError ? 422 : 503).json({ error: err.code, detail: err.detail });
      return;
    }
    res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/merkle', checkOrigin, authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const payload = req.body;
    const result = await runWorker<Record<string, unknown>>('merkle_proof', payload, 15_000);
    res.json(result);
  } catch (err) {
    if (err instanceof WorkerBusyError) {
      res.status(503).json({ error: 'worker_busy' });
      return;
    }
    if (err instanceof WorkerExecutionError) {
      res.status(err.isInputError ? 422 : 503).json({ error: err.code, detail: err.detail });
      return;
    }
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;
