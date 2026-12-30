import { useState } from 'react';
import { errorMessage, runAnalyticsReport } from '../api';
import { formatMinor } from '../money';

export default function AnalyticsTab() {
  const [reportType, setReportType] = useState<'simpson' | 'robust_outliers' | 'settlement_lag' | 'waterfall'>('simpson');
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [amountsInput, setAmountsInput] = useState('1000,2000,1500,500000,1800,2200');
  const [priorNet, setPriorNet] = useState('100000');
  const [currentNet, setCurrentNet] = useState('125000');
  const [bVol, setBVol] = useState('20000');
  const [bMix, setBMix] = useState('5000');
  const [bFee, setBFee] = useState('-1000');
  const [bTax, setBTax] = useState('-2000');
  const [bTiming, setBTiming] = useState('3000');

  const handleRun = async () => {
    setLoading(true);
    setError(null);
    try {
      let payload: Record<string, unknown> = { reportType };
      if (reportType === 'simpson') {
        payload = {
          reportType: 'simpson',
          periodA: [{ cohort: 'Region North', successes: 90, total: 100 }, { cohort: 'Region South', successes: 45, total: 50 }],
          periodB: [{ cohort: 'Region North', successes: 80, total: 100 }, { cohort: 'Region South', successes: 40, total: 50 }],
        };
      } else if (reportType === 'robust_outliers') {
        payload = { reportType: 'robust_outliers', amountsMinor: amountsInput.split(',').map((s) => s.trim()).filter(Boolean) };
      } else if (reportType === 'settlement_lag') {
        payload = { reportType: 'settlement_lag', cutoffTs: '2026-01-01T00:00:00Z', invoices: [{ invoiceId: 'inv-1', invoiceDate: '2026-01-05', settledDate: '2026-01-06', createdAt: '2026-01-05T10:00:00Z' }] };
      } else if (reportType === 'waterfall') {
        payload = { reportType: 'waterfall', priorNetMinor: Number(priorNet), currentNetMinor: Number(currentNet), buckets: { volume: Number(bVol), channelMix: Number(bMix), feeRate: Number(bFee), taxTds: Number(bTax), timingUnreconciled: Number(bTiming) } };
      }
      const res = await runAnalyticsReport(payload);
      setResult(res);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="tab-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Statistical Analytics &amp; Trap 6 Kernels</h2>
            <p className="muted">Stratified cohort decomposition (Simpson&apos;s Paradox), robust MAD/IQR outliers, settlement lag survival stats, and exact 5-bucket cash waterfall bridge.</p>
          </div>
          <div className="toolbar">
            <select aria-label="Analytics report type" value={reportType} onChange={(e) => setReportType(e.target.value as any)}>
              <option value="simpson">Simpson&apos;s Paradox / Cohort</option>
              <option value="robust_outliers">Robust Outliers (MAD / IQR)</option>
              <option value="settlement_lag">Settlement Lag &amp; Censoring</option>
              <option value="waterfall">5-Bucket Cash Waterfall (₹0.00 Residual)</option>
            </select>
            <button type="button" className="btn btn-primary btn-sm" disabled={loading} onClick={() => void handleRun()}>
              {loading ? 'Running...' : 'Execute Analytics'}
            </button>
          </div>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        {reportType === 'robust_outliers' && (
          <div className="form-row mt-md">
            <label>
              Amounts Minor (comma-separated):
              <input type="text" value={amountsInput} onChange={(e) => setAmountsInput(e.target.value)} />
            </label>
          </div>
        )}

        {reportType === 'waterfall' && (
          <div className="card-grid-4 mt-md">
            <label>Prior Net Minor: <input type="number" value={priorNet} onChange={(e) => setPriorNet(e.target.value)} /></label>
            <label>Current Net Minor: <input type="number" value={currentNet} onChange={(e) => setCurrentNet(e.target.value)} /></label>
            <label>Volume: <input type="number" value={bVol} onChange={(e) => setBVol(e.target.value)} /></label>
            <label>Channel Mix: <input type="number" value={bMix} onChange={(e) => setBMix(e.target.value)} /></label>
            <label>Fee Rate: <input type="number" value={bFee} onChange={(e) => setBFee(e.target.value)} /></label>
            <label>Tax TDS: <input type="number" value={bTax} onChange={(e) => setBTax(e.target.value)} /></label>
            <label>Timing Unreconciled: <input type="number" value={bTiming} onChange={(e) => setBTiming(e.target.value)} /></label>
          </div>
        )}

        {result && (
          <div className="mt-md">
            <h3>Analysis Results ({reportType})</h3>
            {reportType === 'simpson' && (
              <div>
                <p>
                  Simpson&apos;s Paradox Warning:{' '}
                  <span className={result.simpsonsParadoxWarning ? 'pill pill-err' : 'pill pill-ok'}>
                    {String(result.simpsonsParadoxWarning)}
                  </span>
                </p>
                <p className="muted">Blended Period A Rate: {String(result.blendedPeriodARate)} · Period B Rate: {String(result.blendedPeriodBRate)}</p>
                <div className="table-wrap mt-sm">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Cohort</th>
                        <th>Period A Rate</th>
                        <th>Period B Rate</th>
                        <th>Diff</th>
                        <th>Declining</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((result.cohortBreakdown as any[]) || []).map((c, i) => (
                        <tr key={i}>
                          <td>{c.cohort}</td>
                          <td className="mono">{c.periodARate}</td>
                          <td className="mono">{c.periodBRate}</td>
                          <td className="mono">{c.rateDiff}</td>
                          <td><span className={c.declining ? 'pill pill-err' : 'pill pill-ok'}>{String(c.declining)}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {reportType === 'robust_outliers' && (
              <div>
                <div className="card-grid-4">
                  <div className="stat-card">
                    <div className="stat-label">Median</div>
                    <div className="stat-value mono">{formatMinor(String(result.medianMinor), 'INR')}</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">MAD</div>
                    <div className="stat-value mono">{formatMinor(String(result.madMinor), 'INR')}</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">IQR Lower Fence</div>
                    <div className="stat-value mono">{formatMinor(String(result.lowerFenceMinor), 'INR')}</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">IQR Upper Fence</div>
                    <div className="stat-value mono">{formatMinor(String(result.upperFenceMinor), 'INR')}</div>
                  </div>
                </div>
                <h4 className="mt-md">Outliers Detected ({String(result.outlierCount)})</h4>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Index</th>
                        <th className="num">Amount Minor</th>
                        <th className="num">Modified Z</th>
                        <th>IQR Outlier</th>
                        <th>Mod-Z Outlier</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((result.outliers as any[]) || []).map((o, idx) => (
                        <tr key={idx}>
                          <td className="mono">{o.index}</td>
                          <td className="num mono">{formatMinor(o.amountMinor, 'INR')}</td>
                          <td className="num mono">{o.modifiedZScore}</td>
                          <td>{String(o.iqrOutlier)}</td>
                          <td>{String(o.modifiedZOutlier)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {reportType === 'settlement_lag' && (
              <div>
                <div className="card-grid-4">
                  <div className="stat-card">
                    <div className="stat-label">Total Invoices</div>
                    <div className="stat-value mono">{String(result.totalInvoices)}</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">Censored Open Count</div>
                    <div className="stat-value mono">{String(result.censoredOpenCount)}</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">T+1 Ratio</div>
                    <div className="stat-value mono">{String(result.t1Ratio)}</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">T+2 Ratio</div>
                    <div className="stat-value mono">{String(result.t2Ratio)}</div>
                  </div>
                </div>
                <p className="muted mt-sm">{String(result.survivalSummary)}</p>
              </div>
            )}

            {reportType === 'waterfall' && (
              <div>
                <p>
                  Waterfall Invariant (₹0.00 residual):{' '}
                  <span className={result.ok && result.residualMinor === '0' ? 'pill pill-ok' : 'pill pill-err'}>
                    {result.residualMinor === '0' ? 'Valid (Residual ₹0.00)' : `Residual ${result.residualMinor}`}
                  </span>
                </p>
                <div className="table-wrap mt-sm">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Metric</th>
                        <th className="num">Minor Units</th>
                        <th className="num">Decimal</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>Prior Net</td>
                        <td className="num mono">{String(result.priorNetMinor)}</td>
                        <td className="num mono">{formatMinor(String(result.priorNetMinor), 'INR')}</td>
                      </tr>
                      <tr>
                        <td>Current Net</td>
                        <td className="num mono">{String(result.currentNetMinor)}</td>
                        <td className="num mono">{formatMinor(String(result.currentNetMinor), 'INR')}</td>
                      </tr>
                      <tr>
                        <td>Exact Delta</td>
                        <td className="num mono">{String(result.exactDeltaMinor)}</td>
                        <td className="num mono">{formatMinor(String(result.exactDeltaMinor), 'INR')}</td>
                      </tr>
                      {Object.entries((result.buckets as Record<string, string>) || {}).map(([k, v]) => (
                        <tr key={k}>
                          <td>Bucket: {k}</td>
                          <td className="num mono">{v}</td>
                          <td className="num mono">{formatMinor(v, 'INR')}</td>
                        </tr>
                      ))}
                      <tr>
                        <td><strong>Unexplained Residual</strong></td>
                        <td className="num mono"><strong>{String(result.residualMinor)}</strong></td>
                        <td className="num mono"><strong>{formatMinor(String(result.residualMinor), 'INR')}</strong></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

