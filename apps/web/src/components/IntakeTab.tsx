import { useState, type ChangeEvent, type FormEvent } from 'react';
import { errorMessage, parseIntake, reconcileIntake, type StatementInput } from '../api';
import { formatMinor, shortHash, todayIso } from '../money';
import type { Account, IntakeParseResponse, ReconcileResponse, UserRole } from '../types';

interface IntakeTabProps {
  role: UserRole;
  accounts: Account[];
}

const MAX_FILE_BYTES = 1_048_576;

const SAMPLE_CSV = [
  'date,description,currency,amount',
  `${todayIso()},Sample Deposit A,USD,1000.00`,
  `${todayIso()},=HYPERLINK("risk"),USD,250.50`,
  `${todayIso()},Invalid 3-decimal test,USD,10.123`,
].join('\n');

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export default function IntakeTab({ role, accounts }: IntakeTabProps) {
  const canUseIntake = role === 'owner' || role === 'accountant';
  const [action, setAction] = useState<'parse' | 'reconcile'>('parse');
  const [sourceMode, setSourceMode] = useState<'paste' | 'file'>('paste');
  const [filename, setFilename] = useState('statement.csv');
  const [csvText, setCsvText] = useState('');
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [fileFormat, setFileFormat] = useState<'csv' | 'xlsx'>('csv');
  const [defaultCurrency, setDefaultCurrency] = useState('USD');
  const [amountMode, setAmountMode] = useState<'auto' | 'major' | 'minor'>('auto');

  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [toleranceDays, setToleranceDays] = useState(3);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [parseResult, setParseResult] = useState<IntakeParseResponse | null>(null);
  const [reconcileResult, setReconcileResult] = useState<ReconcileResponse | null>(null);

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setError('File exceeds 1 MB limit enforced by the Python worker.');
      e.target.value = '';
      return;
    }
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.csv') && !lower.endsWith('.xlsx')) {
      setError('Only .csv and .xlsx files are supported.');
      e.target.value = '';
      return;
    }
    setFilename(file.name);
    if (lower.endsWith('.xlsx')) {
      const buf = new Uint8Array(await file.arrayBuffer());
      setFileFormat('xlsx');
      setFileBase64(bytesToBase64(buf));
    } else {
      const text = await file.text();
      setFileFormat('csv');
      setFileBase64(null);
      setCsvText(text);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setParseResult(null);
    setReconcileResult(null);

    const statement: StatementInput = {
      filename: filename.trim() || `upload.${fileFormat}`,
      format: sourceMode === 'file' ? fileFormat : 'csv',
      defaultCurrency: defaultCurrency.trim().toUpperCase() || undefined,
      amountMode,
      ...(sourceMode === 'file' && fileFormat === 'xlsx' && fileBase64
        ? { contentBase64: fileBase64 }
        : { csvText }),
    };

    if (!statement.contentBase64 && !statement.csvText?.trim()) {
      setError('Upload a .csv / .xlsx file or paste CSV rows first.');
      return;
    }

    setBusy(true);
    try {
      if (action === 'parse') {
        const res = await parseIntake(statement);
        setParseResult(res);
      } else {
        const resolvedAccountId = accountId || accounts[0]?.id;
        if (!resolvedAccountId) {
          throw new Error('Create or select a ledger account first.');
        }
        const res = await reconcileIntake({
          accountId: resolvedAccountId,
          fromDate: fromDate || undefined,
          toDate: toDate || undefined,
          toleranceDays,
          statement,
        });
        setReconcileResult(res);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!canUseIntake) {
    return (
      <section className="panel">
        <h2>Statement Intake &amp; Reconciliation</h2>
        <p className="muted">Your role ({role}) is read-only. Parsing and reconciling bank statements require owner or accountant access.</p>
      </section>
    );
  }

  return (
    <div className="tab-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Statement Intake &amp; Bank Reconciliation</h2>
            <p className="muted">Processed by the sandboxed stdlib Python worker with XXE, zip-bomb, exact Decimal, and CSV-formula guards.</p>
          </div>
          <div className="segmented-tabs">
            <button type="button" className={action === 'parse' ? 'seg-btn active' : 'seg-btn'} onClick={() => setAction('parse')}>
              Parse &amp; Inspect
            </button>
            <button type="button" className={action === 'reconcile' ? 'seg-btn active' : 'seg-btn'} onClick={() => setAction('reconcile')}>
              Reconcile vs Account
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="stack-form">
          <div className="row-actions">
            <div className="segmented-tabs">
              <button type="button" className={sourceMode === 'paste' ? 'seg-btn active' : 'seg-btn'} onClick={() => setSourceMode('paste')}>
                Paste CSV
              </button>
              <button type="button" className={sourceMode === 'file' ? 'seg-btn active' : 'seg-btn'} onClick={() => setSourceMode('file')}>
                Upload .csv / .xlsx
              </button>
            </div>
            {sourceMode === 'paste' && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setFilename('sample.csv'); setFileFormat('csv'); setCsvText(SAMPLE_CSV); }}>
                Load Sample CSV
              </button>
            )}
          </div>

          <div className="form-row-3">
            <label className="field">
              <span>Filename</span>
              <input type="text" maxLength={160} value={filename} onChange={(e) => setFilename(e.target.value)} />
            </label>
            <label className="field">
              <span>Default Currency</span>
              <input type="text" maxLength={3} value={defaultCurrency} onChange={(e) => setDefaultCurrency(e.target.value.toUpperCase())} />
            </label>
            <label className="field">
              <span>Amount Mode</span>
              <select value={amountMode} onChange={(e) => setAmountMode(e.target.value as 'auto' | 'major' | 'minor')}>
                <option value="auto">auto (major decimal)</option>
                <option value="major">major (e.g. 125.00)</option>
                <option value="minor">minor integer (e.g. 12500)</option>
              </select>
            </label>
          </div>

          {sourceMode === 'file' ? (
            <label className="field">
              <span>Select Statement File (max 1 MB)</span>
              <input type="file" accept=".csv,.xlsx" onChange={(e) => void handleFileChange(e)} />
              {fileBase64 && fileFormat === 'xlsx' && (
                <small className="field-hint">Loaded XLSX in memory ({filename}, ready for worker).</small>
              )}
            </label>
          ) : (
            <label className="field">
              <span>CSV Content</span>
              <textarea
                rows={6}
                className="mono"
                placeholder="date,description,currency,amount"
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
              />
            </label>
          )}

          {action === 'reconcile' && (
            <div className="form-row-4">
              <label className="field">
                <span>Ledger Account</span>
                <select value={accountId || accounts[0]?.id || ''} onChange={(e) => setAccountId(e.target.value)}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} · {a.name} ({a.currency})
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>From Date</span>
                <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
              </label>
              <label className="field">
                <span>To Date</span>
                <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
              </label>
              <label className="field">
                <span>Tolerance Days (0–30)</span>
                <input
                  type="number"
                  min={0}
                  max={30}
                  value={toleranceDays}
                  onChange={(e) => setToleranceDays(Math.max(0, Math.min(30, Number(e.target.value) || 0)))}
                />
              </label>
            </div>
          )}

          {error && <div className="alert alert-error">{error}</div>}

          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Running Python Worker...' : action === 'parse' ? 'Parse Statement' : 'Run Reconciliation'}
          </button>
        </form>
      </section>

      {parseResult && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Parsed Result: {parseResult.filename}</h2>
              <p className="muted mono">Intake ID: {parseResult.intakeId} · SHA-256: {shortHash(parseResult.sha256)}</p>
            </div>
            <div className="row-actions">
              <span className="pill pill-ok">{parseResult.rowCount} valid</span>
              <span className={parseResult.skippedRows > 0 ? 'pill pill-warn' : 'pill pill-neutral'}>
                {parseResult.skippedRows} skipped
              </span>
              {parseResult.formulaRiskCount > 0 && (
                <span className="pill pill-err">{parseResult.formulaRiskCount} formula risk neutralized</span>
              )}
            </div>
          </div>

          <div className="currency-totals-grid">
            {Object.entries(parseResult.currencyTotals).map(([ccy, total]) => (
              <div key={ccy} className="currency-card">
                <div className="currency-card-head">
                  <span className="currency-code">{ccy}</span>
                  <span className="pill pill-neutral">Statement Net</span>
                </div>
                <div className="stat-value mono">{formatMinor(total, ccy)}</div>
                <div className="stat-sub mono">Minor: {total}</div>
              </div>
            ))}
          </div>

          {parseResult.warnings.length > 0 && (
            <div className="warning-list">
              <h4>Warnings ({parseResult.warningCount})</h4>
              <ul>
                {parseResult.warnings.map((w, idx) => (
                  <li key={`${w.code}-${idx}`} className="mono">
                    {w.row ? `Row ${w.row}: ` : ''}{w.code}{w.detail ? ` — ${w.detail}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Row</th>
                  <th>Date</th>
                  <th>Description</th>
                  <th>CCY</th>
                  <th className="num">Amount</th>
                  <th>Flags</th>
                </tr>
              </thead>
              <tbody>
                {parseResult.rows.map((r) => (
                  <tr key={`${r.rowNumber}-${r.fingerprint}`}>
                    <td className="mono">{r.rowNumber}</td>
                    <td className="mono">{r.entryDate}</td>
                    <td className="mono">{r.description || '—'}</td>
                    <td className="mono">{r.currency}</td>
                    <td className="num mono">{formatMinor(r.amountMinor, r.currency)}</td>
                    <td>
                      <div className="row-actions">
                        {r.formulaRisk && <span className="pill pill-err">formula neutralized</span>}
                        {r.duplicateInBatch && <span className="pill pill-warn">dup in batch</span>}
                        {!r.formulaRisk && !r.duplicateInBatch && <span className="muted">clean</span>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {reconcileResult && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Reconciliation: {reconcileResult.account.code} · {reconcileResult.account.name}</h2>
              <p className="muted mono">
                Intake {reconcileResult.intakeId} · Tolerance ±{reconcileResult.toleranceDays} day(s)
              </p>
            </div>
            <span className={reconcileResult.reconciled ? 'pill pill-ok' : 'pill pill-err'}>
              {reconcileResult.reconciled ? 'Reconciled (Zero Variance)' : 'Discrepancies Found'}
            </span>
          </div>

          <div className="card-grid-4">
            <div className="stat-card">
              <div className="stat-label">Statement Net ({reconcileResult.currency})</div>
              <div className="stat-value mono">{formatMinor(reconcileResult.statementNetMinor, reconcileResult.currency)}</div>
              <div className="stat-sub">{reconcileResult.counts.statementRows} statement rows</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Ledger Net ({reconcileResult.currency})</div>
              <div className="stat-value mono">{formatMinor(reconcileResult.ledgerNetMinor, reconcileResult.currency)}</div>
              <div className="stat-sub">{reconcileResult.counts.ledgerLines} ledger lines</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Variance</div>
              <div className="stat-value mono">{formatMinor(reconcileResult.varianceMinor, reconcileResult.currency)}</div>
              <div className="stat-sub mono">Minor: {reconcileResult.varianceMinor}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Match Summary</div>
              <div className="stat-value mono">{reconcileResult.counts.matchedExact} exact / {reconcileResult.counts.matchedDateWindow} window</div>
              <div className="stat-sub">
                {reconcileResult.counts.unmatchedStatement} stmt · {reconcileResult.counts.unmatchedLedger} ledger · {reconcileResult.counts.currencyMismatches} ccy mismatch
              </div>
            </div>
          </div>

          {(reconcileResult.unmatchedStatement.length > 0 || reconcileResult.unmatchedLedger.length > 0) && (
            <div className="two-col-grid">
              <div>
                <h3>Unmatched Statement Rows ({reconcileResult.unmatchedStatement.length})</h3>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead><tr><th>Row</th><th>Date</th><th>Description</th><th className="num">Amount</th></tr></thead>
                    <tbody>
                      {reconcileResult.unmatchedStatement.map((r) => (
                        <tr key={r.rowNumber}>
                          <td className="mono">{r.rowNumber}</td>
                          <td className="mono">{r.entryDate}</td>
                          <td>{r.description}</td>
                          <td className="num mono">{formatMinor(r.amountMinor, r.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div>
                <h3>Unmatched Ledger Lines ({reconcileResult.unmatchedLedger.length})</h3>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead><tr><th>Date</th><th>Description</th><th className="num">Amount</th></tr></thead>
                    <tbody>
                      {reconcileResult.unmatchedLedger.map((l) => (
                        <tr key={l.lineId}>
                          <td className="mono">{l.entryDate}</td>
                          <td>{l.description}</td>
                          <td className="num mono">{formatMinor(l.amountMinor, reconcileResult.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {reconcileResult.matchedDateWindow.length > 0 && (
            <div className="table-wrap mt-md">
              <h3>Matched Within Date Window ({reconcileResult.matchedDateWindow.length})</h3>
              <table className="data-table">
                <thead>
                  <tr><th>Stmt Row</th><th>Stmt Date</th><th>Ledger Date</th><th>Diff Days</th><th className="num">Amount</th></tr>
                </thead>
                <tbody>
                  {reconcileResult.matchedDateWindow.map((m) => (
                    <tr key={`${m.statementRowNumber}-${m.ledgerLineId}`}>
                      <td className="mono">{m.statementRowNumber}</td>
                      <td className="mono">{m.statementDate}</td>
                      <td className="mono">{m.ledgerDate}</td>
                      <td className="mono">±{m.dateDiffDays}</td>
                      <td className="num mono">{formatMinor(m.amountMinor, reconcileResult.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}