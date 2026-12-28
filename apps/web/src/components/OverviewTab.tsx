import { useCallback, useEffect, useState } from 'react';
import { errorMessage, getTrialBalance } from '../api';
import { formatMinor } from '../money';
import type { HealthzResponse, ReadyzResponse, TabId, TrialBalanceResponse } from '../types';

interface OverviewTabProps {
  health: HealthzResponse | null;
  ready: ReadyzResponse | null;
  periodCount: number;
  accountCount: number;
  onRefreshSystem: () => void;
  onNavigate: (tab: TabId) => void;
  refreshTick: number;
}

export default function OverviewTab({
  health,
  ready,
  periodCount,
  accountCount,
  onRefreshSystem,
  onNavigate,
  refreshTick,
}: OverviewTabProps) {
  const [asOf, setAsOf] = useState('');
  const [tb, setTb] = useState<TrialBalanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadTb = useCallback(async (dateFilter: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await getTrialBalance(dateFilter || undefined);
      setTb(data);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTb(asOf);
  }, [loadTb, asOf, refreshTick]);

  return (
    <div className="tab-stack">
      <div className="card-grid-4">
        <div className="stat-card">
          <div className="stat-label">PostgreSQL</div>
          <div className="stat-value">
            <span className={ready?.postgres.ok ? 'pill pill-ok' : 'pill pill-err'}>
              {ready ? (ready.postgres.ok ? 'Connected' : ready.postgres.reason ?? 'Down') : 'Checking...'}
            </span>
          </div>
          <div className="stat-sub">FORCE RLS + Append-only Ledger</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">MongoDB Atlas</div>
          <div className="stat-value">
            <span className={ready?.mongo.ok ? 'pill pill-ok' : 'pill pill-err'}>
              {ready ? (ready.mongo.ok ? 'Connected' : ready.mongo.reason ?? 'Down') : 'Checking...'}
            </span>
          </div>
          <div className="stat-sub">Outbox Event Mirror</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Python Worker</div>
          <div className="stat-value">
            <span className={ready?.worker.ok ? 'pill pill-ok' : 'pill pill-err'}>
              {ready ? (ready.worker.ok ? 'Ready' : ready.worker.reason ?? 'Down') : 'Checking...'}
            </span>
          </div>
          <div className="stat-sub">Stdlib CSV/XLSX &amp; Forensics</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">API Runtime</div>
          <div className="stat-value mono">
            {health ? `${Math.round(health.mem_rss_mb)} MB RSS` : '—'}
          </div>
          <div className="stat-sub">
            {health ? `Uptime ${Math.round(health.uptime_s)}s` : 'Health probe pending'} · {periodCount} periods · {accountCount} accts
          </div>
        </div>
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Exact BIGINT Trial Balance</h2>
            <p className="muted">Computed in PostgreSQL numeric/BIGINT and summed client-side with BigInt—zero floating point.</p>
          </div>
          <div className="toolbar">
            <label className="inline-field">
              <span>As of</span>
              <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
            </label>
            {asOf && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAsOf('')}>
                Clear
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { onRefreshSystem(); void loadTb(asOf); }}>
              Refresh
            </button>
          </div>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        {loading ? (
          <p className="muted">Loading trial balance...</p>
        ) : tb ? (
          <>
            {tb.totalsByCurrency.length === 0 ? (
              <div className="empty-state">
                <p>No accounts or posted lines yet.</p>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => onNavigate('ledger')}>
                  Open Ledger Setup
                </button>
              </div>
            ) : (
              <>
                <div className="currency-totals-grid">
                  {tb.totalsByCurrency.map((tot) => (
                    <div key={tot.currency} className="currency-card">
                      <div className="currency-card-head">
                        <span className="currency-code">{tot.currency}</span>
                        <span className={tot.balanced ? 'pill pill-ok' : 'pill pill-err'}>
                          {tot.balanced ? 'Balanced' : 'Imbalanced'}
                        </span>
                      </div>
                      <dl className="mini-kv">
                        <div>
                          <dt>Total Debits</dt>
                          <dd className="mono">{formatMinor(tot.debitMinor, tot.currency)}</dd>
                        </div>
                        <div>
                          <dt>Total Credits</dt>
                          <dd className="mono">{formatMinor(tot.creditMinor, tot.currency)}</dd>
                        </div>
                        <div>
                          <dt>Net</dt>
                          <dd className="mono">{formatMinor(tot.netMinor, tot.currency)}</dd>
                        </div>
                      </dl>
                    </div>
                  ))}
                </div>

                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Code</th>
                        <th>Account</th>
                        <th>Type</th>
                        <th>CCY</th>
                        <th className="num">Debits</th>
                        <th className="num">Credits</th>
                        <th className="num">Net</th>
                        <th className="num">Lines</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tb.accounts.map((acc) => (
                        <tr key={acc.accountId}>
                          <td className="mono">{acc.code}</td>
                          <td>{acc.name}</td>
                          <td><span className="pill pill-neutral">{acc.accountType}</span></td>
                          <td className="mono">{acc.currency}</td>
                          <td className="num mono">{formatMinor(acc.debitMinor, acc.currency)}</td>
                          <td className="num mono">{formatMinor(acc.creditMinor, acc.currency)}</td>
                          <td className="num mono">{formatMinor(acc.netMinor, acc.currency)}</td>
                          <td className="num mono">{acc.lineCount}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        ) : null}
      </section>

      <section className="panel">
        <h3>Quick Actions</h3>
        <div className="quick-actions">
          <button type="button" className="btn btn-secondary" onClick={() => onNavigate('ledger')}>
            Post Journal Entry
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => onNavigate('intake')}>
            Parse / Reconcile CSV &amp; XLSX
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => onNavigate('forensics')}>
            Run Forensic Scan &amp; Benford
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => onNavigate('audit')}>
            Verify Audit Hash-Chain
          </button>
        </div>
      </section>
    </div>
  );
}