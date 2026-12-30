import { sendJson } from '../api';

export interface PendingOp {
  id: string;
  createdAt: number;
  method: 'POST';
  path: string;
  body: string;
  idempotencyKey: string;
  description: string;
  status: 'pending' | 'failed';
  lastError?: string;
}

const DB_NAME = 'ironledger_offline_queue';
const STORE_NAME = 'pending_ops';
const DB_VERSION = 1;

function getIndexedDB(): IDBFactory {
  if (typeof window === 'undefined' || !window.indexedDB) {
    throw new Error('IndexedDB is not available in this browser environment');
  }
  return window.indexedDB;
}

export function openOfflineQueueDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const idb = getIndexedDB();
    const request = idb.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = (event) => {
      resolve((event.target as IDBOpenDBRequest).result);
    };

    request.onerror = (event) => {
      reject(new Error(`Failed to open IndexedDB: ${(event.target as IDBOpenDBRequest).error?.message ?? 'unknown'}`));
    };
  });
}

export async function enqueueDraft(op: Omit<PendingOp, 'createdAt' | 'status'>): Promise<PendingOp> {
  const db = await openOfflineQueueDb();
  const fullOp: PendingOp = {
    ...op,
    createdAt: Date.now(),
    status: 'pending',
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(fullOp);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to enqueue draft'));
    });
  } finally {
    db.close();
  }
  return fullOp;
}

export async function listDrafts(): Promise<PendingOp[]> {
  const db = await openOfflineQueueDb();
  try {
    return await new Promise<PendingOp[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const drafts = req.result as PendingOp[];
        drafts.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        resolve(drafts);
      };
      req.onerror = () => reject(req.error || new Error('Failed to list drafts'));
    });
  } finally {
    db.close();
  }
}

export async function removeDraft(id: string): Promise<void> {
  const db = await openOfflineQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to remove draft'));
    });
  } finally {
    db.close();
  }
}

export async function clearDrafts(): Promise<void> {
  const db = await openOfflineQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to clear drafts'));
    });
  } finally {
    db.close();
  }
}

async function markDraftFailed(op: PendingOp, status: number, rawMessage: string): Promise<void> {
  const safeMsg = rawMessage.replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, 150);
  const db = await openOfflineQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const updated: PendingOp = {
        ...op,
        status: 'failed',
        lastError: `HTTP ${status}: ${safeMsg || 'Client error'}`,
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to mark draft failed'));
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted while marking draft failed'));
      store.put(updated);
    });
  } finally {
    db.close();
  }
}

export async function replayDrafts(sender?: (op: PendingOp) => Promise<Response>): Promise<{ replayed: number; failed: number; remaining: number }> {
  const drafts = await listDrafts();
  let replayed = 0;
  let failed = 0;

  for (const op of drafts) {
    try {
      if (sender) {
        const res = await sender(op);
        if (res.ok) {
          await removeDraft(op.id);
          replayed++;
        } else if (res.status >= 400 && res.status < 500) {
          const text = await res.text().catch(() => '');
          await markDraftFailed(op, res.status, text);
          failed++;
        } else {
          failed++;
        }
      } else {
        await sendJson(op.path, {
          method: op.method,
          headers: { 'Idempotency-Key': op.idempotencyKey },
          body: op.body,
        });
        await removeDraft(op.id);
        replayed++;
      }
    } catch (err: unknown) {
      const maybeErr = err && typeof err === 'object' ? (err as { status?: unknown; message?: unknown }) : null;
      const status = typeof maybeErr?.status === 'number' ? maybeErr.status : 0;
      if (status >= 400 && status < 500) {
        await markDraftFailed(op, status, typeof maybeErr?.message === 'string' ? maybeErr.message : 'Client error');
      }
      failed++;
    }
  }

  const remainingDrafts = await listDrafts();
  return { replayed, failed, remaining: remainingDrafts.length };
}
