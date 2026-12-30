import { Fragment, useCallback, useEffect, useState } from 'react';
import { dispatchOutbox, errorMessage, listAudit, listOutbox, verifyAudit } from '../api';
import { formatDateTime, shortHash } from '../money';
import type { AuditEvent, AuditVerifyResult, OutboxEvent, UserRole } from '../types';
import VirtualizedGrid from './VirtualizedGrid';

interface AuditTabProps {
  role: UserRole;
}

export default function AuditTab({ role }: AuditTabProps) {
  const isOwner = role === 'owner';

  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [afterSeq, setAfterSeq] = useState('0');
  const [expandedSeq, setExpandedSeq] = useState<string | null>(null);
  const [verifyRes, setVerifyRes] = useState<AuditVerifyResult | null>(null);
  const [auditErr, setAuditErr] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

  const [outbox, setOutbox] = useState<OutboxEvent[]>([]);
  const [outboxErr, setOutboxErr] = useState<string | null>(null);
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [dispatchSummary, setDispatchSummary] = useState<Record<string, unknown> | null>(null);

  const loadAuditPage = useCallback(async (cursor: string) => {
    setAuditErr(null);
    try {
      const res = await listAudit(50, cursor);
      setEvents(res.events);
    } catch (err) {
      setAuditErr(errorMessage(err));
    }
  }, []);

  const loadOutbox = useCallback(async () => {
    setOutboxErr(null);
    try {
      const res = await listOutbox(50);
      setOutbox(res.events);
    } catch (err) {
      setOutboxErr(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadAuditPage(afterSeq);
    void loadOutbox();
  }, [loadAuditPage, loadOutbox, afterSeq]);

  const handleVerify = async () => {
    setVerifying(true);
    setAuditErr(null);
    try {
      setVerifyRes(await verifyAudit());
    } catch (err) {
      setAuditErr(errorMessage(err));
    } finally {
      setVerifying(false);
    }
  };

  const handleDispatch = async () => {
    setDispatchBusy(true);
    setOutboxErr(null);
    try {
      const summary = await dispatchOutbox();
      setDispatchSummary(summary);
      await loadOutbox();
    } catch (err) {
      setOutboxErr(errorMessage(err));
    } finally {
      setDispatchBusy(false);
    }
  };

  const lastSeq = events.length > 0 ? events[events.length - 1].seq : null;

  return (
    <div className="tab-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Cryptographic Audit Log</h2>
            <p className="muted">Append-only SHA-256 hash-chained records enforced by PostgreSQL triggers.</p>
          </div>
          <div className="toolbar">
            <button type="button" className="btn btn-primary btn-sm" disabled={verifying} onClick={() => void handleVerify()}>
              {verifying ? 'Verifying...' : 'Verify Hash Chain'}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setAfterSeq('0'); void loadAuditPage('0'); }}>
              First Page
            </button>
            {lastSeq && events.length === 50 && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAfterSeq(lastSeq)}>
                Next Page →
              </button>
            )}
          </div>
        </div>

        {verifyRes && (
          <div className={verifyRes.valid ? 'alert alert-ok mono' : 'alert alert-error mono'}>
            {verifyRes.valid
              ? `VALID — ${verifyRes.eventCount} events verified · lastSeq=${verifyRes.lastSeq} · headHash=${verifyRes.headHash}`
              : `BROKEN at seq ${verifyRes.brokenAtSeq} (${verifyRes.reason}) after ${verifyRes.checkedCount} events`}
          </div>
        )}

        {auditErr && <div className="alert alert-error">{auditErr}</div>}

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Seq</th>
                <th>Action</th>
                <th>Actor</th>
                <th>Entity</th>
                <th>Hash</th>
                <th>Timestamp</th>
                <th className="num">Payload</th>
              </tr>
            </thead>
            <tbody>
              {events.length === 0 ? (
                <tr><td colSpan={7} className="muted">No audit events at cursor &gt; {afterSeq}.</td></tr>
              ) : (
                events.map((ev) => (
                  <Fragment key={ev.seq}>
                    <tr>
                      <td className="mono">{ev.seq}</td>
                      <td><span className="pill pill-neutral mono">{ev.action}</span></td>
                      <td>{ev.actor}</td>
                      <td className="mono tiny-note">{ev.entityType}:{shortHash(ev.entityId)}</td>
                      <td className="mono tiny-note" title={ev.entryHash}>{shortHash(ev.entryHash)}</td>
                      <td className="mono tiny-note">{formatDateTime(ev.createdAt)}</td>
                      <td className="num">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setExpandedSeq(expandedSeq === ev.seq ? null : ev.seq)}
                        >
                          {expandedSeq === ev.seq ? 'Hide' : 'JSON'}
                        </button>
                      </td>
                    </tr>
                    {expandedSeq === ev.seq && (
                      <tr key={`${ev.seq}-payload`}>
                        <td colSpan={7} className="payload-cell">
                          <pre className="json-pre">{JSON.stringify({ prevHash: ev.prevHash, entryHash: ev.entryHash, payload: ev.payload }, null, 2)}</pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>MongoDB Atlas Outbox Queue</h2>
            <p className="muted">Transactional outbox mirror with retries and dead-letter visibility.</p>
          </div>
          <div className="toolbar">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOutbox()}>
              Refresh
            </button>
            {isOwner && (
              <button type="button" className="btn btn-primary btn-sm" disabled={dispatchBusy} onClick={() => void handleDispatch()}>
                {dispatchBusy ? 'Dispatching...' : 'Dispatch Pending Now'}
              </button>
            )}
          </div>
        </div>

        {dispatchSummary && (
          <div className="status-pills mb-sm">
            {Object.entries(dispatchSummary).map(([k, v]) => (
              <span key={k} className="pill pill-ok mono">{k}: {String(v)}</span>
            ))}
          </div>
        )}

        {outboxErr && <div className="alert alert-error">{outboxErr}</div>}

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Event</th>
                <th>Aggregate</th>
                <th>Status</th>
                <th className="num">Attempts</th>
                <th>Dispatched</th>
                <th>Last Error</th>
              </tr>
            </thead>
            <tbody>
              {outbox.length === 0 ? (
                <tr><td colSpan={6} className="muted">No outbox events recorded yet.</td></tr>
              ) : (
                outbox.map((ev) => (
                  <tr key={ev.id}>
                    <td className="mono">{ev.eventType}</td>
                    <td className="mono tiny-note">{ev.aggregateType}:{shortHash(ev.aggregateId)}</td>
                    <td>
                      <span className={
                        ev.status === 'dispatched' ? 'pill pill-ok' : ev.status === 'pending' ? 'pill pill-warn' : 'pill pill-err'
                      }>
                        {ev.status}
                      </span>
                    </td>
                    <td className="num mono">{ev.attempts}</td>
                    <td className="mono tiny-note">{ev.dispatchedAt ? formatDateTime(ev.dispatchedAt) : '—'}</td>
                    <td className="mono tiny-note muted">{ev.lastError ?? '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <VirtualizedGrid />
    </div>
  );
}