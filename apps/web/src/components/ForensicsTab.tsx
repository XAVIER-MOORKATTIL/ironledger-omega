import { useCallback, useEffect, useMemo, useState } from 'react';
import { errorMessage, runForensicsScan, verifyAudit } from '../api';
import { formatMinor, shortHash } from '../money';
import type { Account, AuditVerifyResult, ForensicsScanResponse } from '../types';
import BenfordChart from './BenfordChart';

interface ForensicsTabProps {
  accounts: Account[];
}

export default function ForensicsTab({ accounts }: ForensicsTabProps) {
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [includeAudit, setIncludeAudit] = useState(true);
  const [report, setReport] = useState<ForensicsScanResponse | null>(null);
  const [tsVerify, setTsVerify] = useState<AuditVerifyResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const executeScan = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [scanRes, tsRes] = await Promise.all([
        runForensicsScan({ fromDate: fromDate || undefined, toDate: toDate || undefined, includeAudit }),
        includeAudit ? verifyAudit() : Promise.resolve(null),
      ]);
      setReport(scanRes);
      setTsVerify(tsRes);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [fromDate, toDate, includeAudit]);

  useEffect(() => {
    void executeScan();
  }, [executeScan]);

  const hashMatch =
    report?.auditChain?.valid &&
    tsVerify?.valid &&
    report.auditChain.headHash === tsVerify.headHash;

  return (
    <div className="tab-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Independent Forensic Scan</h2>
            <p className="muted">Cross-verifies double-entry balance, audit SHA-256 hash-chain (TS vs Python), duplicates, round-amount skew, and Benford&apos;s Law.</p>
          </div>
          <div className="toolbar">
            <input type="date" aria-label="From date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
            <input type="date" aria-label="To date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            <label className="checkbox-inline">
              <input type="checkbox" checked={includeAudit} onChange={(e) => setIncludeAudit(e.target.checked)} />
              <span>Audit Chain</span>
            </label>
            <button type="button" className="btn btn-primary btn-sm" disabled={loading} onClick={() => void executeScan()}>
              {loading ? 'Scanning...' : 'Run Scan'}
            </button>
          </div>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        {report && (
          <>
            {(report.entriesTruncated || report.auditTruncated) && (
              <div className="alert alert-warn">
                Scan window truncated to safety caps ({report.entriesTruncated ? 'entries > 5,000' : ''}{report.entriesTruncated && report.auditTruncated ? ', ' : ''}{report.auditTruncated ? 'audit > 10,000' : ''}). Narrow the date filter for complete coverage.
              </div>
            )}

            <div className="card-grid-4">
              <div className="stat-card">
                <div className="stat-label">Balance Integrity</div>
                <div className="stat-value">
                  <span className={report.balanceCheck.valid ? 'pill pill-ok' : 'pill pill-err'}>
                    {report.balanceCheck.valid ? 'Valid' : `${report.balanceCheck.unbalancedCount} broken`}
                  </span>
                </div>
                <div className="stat-sub">{report.balanceCheck.checkedEntries} entries checked</div>
              </div>
              <div className="stat-card">
                <div className="stat-label">TS vs Python Audit Chain</div>
                <div className="stat-value">
                  {!report.auditChain ? (
                    <span className="pill pill-neutral">Skipped</span>
                  ) : hashMatch ? (
                    <span className="pill pill-ok">Match Verified</span>
                  ) : report.auditChain.valid ? (
                    <span className="pill pill-warn">Python Valid</span>
                  ) : (
                    <span className="pill pill-err">Tamper Detected</span>
                  )}
                </div>
                <div className="stat-sub mono">
                  {report.auditChain?.valid ? shortHash(report.auditChain.headHash) : report.auditChain?.reason ?? '—'}
                </div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Duplicate Account Legs</div>
                <div className="stat-value mono">{report.duplicateCount}</div>
                <div className="stat-sub">Same date, account, currency &amp; amount</div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Round Amounts</div>
                <div className="stat-value mono">
                  {report.roundAmounts.divisibleBy10000} / {report.roundAmounts.postedLineCount}
                </div>
                <div className="stat-sub mono">
                  ÷10,000 minor: {(Number(report.roundAmounts.ratioDivisibleBy10000) * 100).toFixed(1)}% · ÷100,000: {(Number(report.roundAmounts.ratioDivisibleBy100000) * 100).toFixed(1)}%
                </div>
              </div>
            </div>

            {report.workerMetrics && (
              <p className="muted tiny-note mono">
                Worker: Python {report.workerMetrics.pythonVersion ?? '?'}
                {report.workerMetrics.vmRssKb ? ` · VmRSS ${report.workerMetrics.vmRssKb}` : ''}
                {report.workerMetrics.vmHwmKb ? ` · VmHWM ${report.workerMetrics.vmHwmKb}` : ''}
              </p>
            )}
          </>
        )}
      </section>

      {report && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Benford&apos;s Law First-Digit Screen</h2>
              <p className="muted">
                Sample: {report.benford.sampleSize} posted lines (minimum {report.benford.expectedMinSample} required for chi-square test).
              </p>
            </div>
            <span className={
              report.benford.status === 'insufficient_sample'
                ? 'pill pill-neutral'
                : report.benford.flagged
                ? 'pill pill-err'
                : 'pill pill-ok'
            }>
              {report.benford.status === 'insufficient_sample'
                ? `Insufficient sample (${report.benford.sampleSize}/${report.benford.expectedMinSample})`
                : report.benford.flagged
                ? `Flagged (${report.benford.significance})`
                : `Within Expected (χ² = ${report.benford.chiSquare})`}
            </span>
          </div>

          <BenfordChart digits={report.benford.digits} showObserved={report.benford.status === 'ok'} />

          <div className="table-wrap mt-md">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Leading Digit</th>
                  <th className="num">Observed Count</th>
                  <th className="num">Expected Count</th>
                  <th className="num">Observed %</th>
                  <th className="num">Expected %</th>
                </tr>
              </thead>
              <tbody>
                {report.benford.digits.map((d) => (
                  <tr key={d.digit}>
                    <td className="mono">{d.digit}</td>
                    <td className="num mono">{d.observed}</td>
                    <td className="num mono">{d.expected ?? '—'}</td>
                    <td className="num mono">{d.observedPct ? `${d.observedPct}%` : '—'}</td>
                    <td className="num mono">{d.expectedPct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted tiny-note mono">
            Chi-square critical thresholds (df=8): p&lt;0.05 = {report.benford.criticalValues.p05} · p&lt;0.01 = {report.benford.criticalValues.p01} · p&lt;0.001 = {report.benford.criticalValues.p001}
          </p>
        </section>
      )}

      {report && (
        <section className="panel">
          <h3>Duplicate Account Legs ({report.duplicateCount})</h3>
          {report.duplicates.length === 0 ? (
            <p className="muted">No duplicate posted legs detected in this date window.</p>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Account</th>
                    <th>CCY</th>
                    <th className="num">Abs Amount</th>
                    <th className="num">Count</th>
                    <th>Journal Entry IDs</th>
                  </tr>
                </thead>
                <tbody>
                  {report.duplicates.map((dup, idx) => {
                    const acct = accountMap.get(dup.accountId);
                    return (
                      <tr key={`${dup.entryDate}-${dup.accountId}-${idx}`}>
                        <td className="mono">{dup.entryDate}</td>
                        <td>{acct ? `${acct.code} · ${acct.name}` : shortHash(dup.accountId)}</td>
                        <td className="mono">{dup.currency}</td>
                        <td className="num mono">{formatMinor(dup.absAmountMinor, dup.currency)}</td>
                        <td className="num mono">{dup.occurrences}</td>
                        <td className="mono tiny-note">{dup.entryIds.map(shortHash).join(', ')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}