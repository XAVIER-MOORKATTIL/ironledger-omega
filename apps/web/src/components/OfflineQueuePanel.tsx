import { useCallback, useEffect, useState } from 'react';
import { enqueueDraft, listDrafts, removeDraft, replayDrafts, type PendingOp } from '../lib/offlineQueue';
import { errorMessage } from '../api';

interface OfflineQueuePanelProps {
  onQueueChanged?: () => void;
  getDraftPayload?: () => { path: string; body: string; description: string; idempotencyKey: string } | null;
  onDraftQueued?: () => void;
  onReplayed?: () => void;
}

export default function OfflineQueuePanel({ onQueueChanged, getDraftPayload, onDraftQueued, onReplayed }: OfflineQueuePanelProps) {
  const [isOnline, setIsOnline] = useState<boolean>(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [drafts, setDrafts] = useState<PendingOp[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const refreshDrafts = useCallback(async () => {
    try {
      const items = await listDrafts();
      setDrafts(items);
      onQueueChanged?.();
    } catch {
      // IndexedDB error ignored or handled
    }
  }, [onQueueChanged]);

  useEffect(() => {
    void refreshDrafts();
    const handleOnline = () => {
      setIsOnline(true);
      setStatusMsg({ kind: 'ok', text: 'Browser online. Replaying offline draft queue...' });
      void handleReplay();
    };
    const handleOffline = () => {
      setIsOnline(false);
      setStatusMsg({ kind: 'err', text: 'Browser offline. Edits will be queued in IndexedDB.' });
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [refreshDrafts]);

  const handleQueueDraft = async () => {
    setStatusMsg(null);
    if (!getDraftPayload) {
      setStatusMsg({ kind: 'err', text: 'No active draft payload available.' });
      return;
    }
    const payload = getDraftPayload();
    if (!payload) {
      setStatusMsg({ kind: 'err', text: 'Complete journal form before queuing offline draft.' });
      return;
    }
    try {
      await enqueueDraft({
        id: crypto.randomUUID(),
        method: 'POST',
        path: payload.path,
        body: payload.body,
        idempotencyKey: payload.idempotencyKey,
        description: payload.description,
      });
      setStatusMsg({ kind: 'ok', text: `Draft queued (${payload.description}).` });
      await refreshDrafts();
      onDraftQueued?.();
    } catch (err) {
      setStatusMsg({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleReplay = async () => {
    setLoading(true);
    setStatusMsg(null);
    try {
      const result = await replayDrafts();
      await refreshDrafts();
      setStatusMsg({
        kind: 'ok',
        text: `Replay: ${result.replayed} replayed, ${result.failed} failed, ${result.remaining} remaining.`,
      });
      if (result.replayed > 0) {
          onReplayed?.();
      }
    } catch (err) {
      setStatusMsg({ kind: 'err', text: errorMessage(err) });
    } finally {
      setLoading(false);
    }
  };

  const handleRemove = async (id: string) => {
    try {
      await removeDraft(id);
      await refreshDrafts();
      setStatusMsg({ kind: 'ok', text: 'Removed draft from queue.' });
    } catch (err) {
      setStatusMsg({ kind: 'err', text: errorMessage(err) });
    }
  };

  return (
    <section className="panel" data-testid="offline-queue-panel">
      <div className="panel-header">
        <div>
          <h2>IndexedDB Offline Draft Queue</h2>
          <p className="muted">Zero-loss offline persistence & auto-replay queue via browser IndexedDB.</p>
        </div>
        <div className="toolbar">
          <span className={isOnline ? 'pill pill-ok' : 'pill pill-warn'} data-testid="offline-queue-status">
            {isOnline ? 'Online' : 'Offline'}
          </span>
          <span className="pill pill-neutral" data-testid="offline-queue-count">{drafts.length} queued</span>
          <button type="button" className="btn btn-secondary btn-sm" data-testid="offline-queue-save" onClick={() => void handleQueueDraft()}>
            Queue Offline Draft
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={loading || drafts.length === 0} data-testid="offline-queue-replay" onClick={() => void handleReplay()}>
            {loading ? 'Replaying...' : 'Replay Queue'}
          </button>
        </div>
      </div>

      {statusMsg && <div className={statusMsg.kind === 'ok' ? 'alert alert-ok' : 'alert alert-error'}>{statusMsg.text}</div>}

      {drafts.length === 0 ? (
        <p className="muted">No pending offline drafts in queue.</p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Description</th>
                <th>Path</th>
                <th>Idempotency Key</th>
                <th>Status</th>
                <th className="num">Actions</th>
              </tr>
            </thead>
            <tbody>
              {drafts.map((op) => (
                <tr key={op.id} data-testid="offline-queue-item">
                  <td><strong>{op.description}</strong></td>
                  <td className="mono">{op.path}</td>
                  <td className="mono tiny-note">{op.idempotencyKey}</td>
                  <td>
                    <span className={op.status === 'pending' ? 'pill pill-warn' : 'pill pill-err'}>
                      {op.status}{op.lastError ? ` (${op.lastError})` : ''}
                    </span>
                  </td>
                  <td className="num">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleRemove(op.id)}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
