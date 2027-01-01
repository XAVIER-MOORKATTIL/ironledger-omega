import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  createAccount,
  createJournal,
  createPeriod,
  errorMessage,
  listJournals,
  reverseJournal,
  transitionPeriod,
  updateAccount,
} from '../api';
import { currencyExponent, formatDateTime, formatMinor, parseMajorToMinor, parseMinorExact, shortHash, todayIso } from '../money';
import type { Account, AccountType, JournalEntry, JournalStatus, Period, PeriodStatus, UserRole } from '../types';
import OfflineQueuePanel from './OfflineQueuePanel';
import { enqueueDraft } from '../lib/offlineQueue';

interface DraftLine {
  key: string;
  accountId: string;
  amountInput: string;
  memo: string;
}

interface LedgerTabProps {
  role: UserRole;
  periods: Period[];
  accounts: Account[];
  onDataChanged: () => void;
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `idem-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function makeEmptyLines(accounts: Account[]): DraftLine[] {
  return [
    { key: makeUuid(), accountId: accounts[0]?.id ?? '', amountInput: '', memo: '' },
    { key: makeUuid(), accountId: accounts[1]?.id ?? accounts[0]?.id ?? '', amountInput: '', memo: '' },
  ];
}

export default function LedgerTab({ role, periods, accounts, onDataChanged }: LedgerTabProps) {
  const canManagePeriods = role === 'owner';
  const canPost = role === 'owner' || role === 'accountant';

  // Period form
  const [pStart, setPStart] = useState(`${todayIso().slice(0, 7)}-01`);
  const [pEnd, setPEnd] = useState(todayIso());
  const [periodMsg, setPeriodMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [confirmLockId, setConfirmLockId] = useState<string | null>(null);

  // Account form
  const [aCode, setACode] = useState('');
  const [aName, setAName] = useState('');
  const [aType, setAType] = useState<AccountType>('asset');
  const [aCurrency, setACurrency] = useState('USD');
  const [accountMsg, setAccountMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [editingAcctId, setEditingAcctId] = useState<string | null>(null);
  const [editingAcctName, setEditingAcctName] = useState('');

  // Journal list + filters
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [jFrom, setJFrom] = useState('');
  const [jTo, setJTo] = useState('');
  const [jStatus, setJStatus] = useState<JournalStatus | ''>('');
  const [jLoading, setJLoading] = useState(true);
  const [jError, setJError] = useState<string | null>(null);
  const [expandedEntryId, setExpandedEntryId] = useState<string | null>(null);

  // Journal post form
  const [entryDate, setEntryDate] = useState(todayIso());
  const [entryDesc, setEntryDesc] = useState('');
  const [entryMode, setEntryMode] = useState<'major' | 'minor'>('major');
  const [idempotencyKey, setIdempotencyKey] = useState(() => makeUuid());
  const [draftLines, setDraftLines] = useState<DraftLine[]>(() => makeEmptyLines(accounts));
  const [postMsg, setPostMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [posting, setPosting] = useState(false);

  // Reverse panel
  const [reversingId, setReversingId] = useState<string | null>(null);
  const [revDate, setRevDate] = useState(todayIso());
  const [revDesc, setRevDesc] = useState('');
  const [revBusy, setRevBusy] = useState(false);

  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const reversedOriginals = useMemo(
    () => new Set(entries.filter((e) => e.reversalOfEntryId).map((e) => e.reversalOfEntryId as string)),
    [entries]
  );

  useEffect(() => {
    setDraftLines((prev) =>
      prev.map((ln, idx) => {
        if (ln.accountId && accountMap.has(ln.accountId)) return ln;
        const fallback = accounts[idx]?.id ?? accounts[0]?.id ?? '';
        return { ...ln, accountId: fallback };
      })
    );
  }, [accounts, accountMap]);

  const loadJournals = useCallback(async () => {
    setJLoading(true);
    setJError(null);
    try {
      const res = await listJournals({
        limit: 100,
        fromDate: jFrom || undefined,
        toDate: jTo || undefined,
        status: jStatus,
      });
      setEntries(res.entries);
    } catch (err) {
      setJError(errorMessage(err));
    } finally {
      setJLoading(false);
    }
  }, [jFrom, jTo, jStatus]);

  useEffect(() => {
    void loadJournals();
  }, [loadJournals]);

  const handleCreatePeriod = async (e: FormEvent) => {
    e.preventDefault();
    setPeriodMsg(null);
    try {
      await createPeriod({ startDate: pStart, endDate: pEnd });
      setPeriodMsg({ kind: 'ok', text: `Created open period ${pStart} to ${pEnd}.` });
      onDataChanged();
    } catch (err) {
      setPeriodMsg({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleTransitionPeriod = async (id: string, status: PeriodStatus) => {
    setPeriodMsg(null);
    try {
      await transitionPeriod(id, status);
      setConfirmLockId(null);
      setPeriodMsg({ kind: 'ok', text: `Period transitioned to ${status}.` });
      onDataChanged();
    } catch (err) {
      setPeriodMsg({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleCreateAccount = async (e: FormEvent) => {
    e.preventDefault();
    setAccountMsg(null);
    try {
      await createAccount({
        code: aCode.trim(),
        name: aName.trim(),
        accountType: aType,
        currency: aCurrency.trim().toUpperCase(),
      });
      setACode('');
      setAName('');
      setAccountMsg({ kind: 'ok', text: 'Account created.' });
      onDataChanged();
    } catch (err) {
      setAccountMsg({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleToggleAccount = async (acct: Account) => {
    setAccountMsg(null);
    try {
      await updateAccount(acct.id, { isActive: !acct.isActive });
      setAccountMsg({ kind: 'ok', text: `${acct.code} marked ${!acct.isActive ? 'active' : 'inactive'}.` });
      onDataChanged();
    } catch (err) {
      setAccountMsg({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleSaveAccountName = async (acctId: string) => {
    setAccountMsg(null);
    try {
      await updateAccount(acctId, { name: editingAcctName.trim() });
      setEditingAcctId(null);
      setAccountMsg({ kind: 'ok', text: 'Account renamed.' });
      onDataChanged();
    } catch (err) {
      setAccountMsg({ kind: 'err', text: errorMessage(err) });
    }
  };

  const draftPreview = useMemo(() => {
    const sums = new Map<string, { count: number; sum: bigint }>();
    const parseErrors: string[] = [];
    const parsedLines: Array<{ accountId: string; currency: string; amountMinor: string; memo?: string }> = [];

    for (let i = 0; i < draftLines.length; i += 1) {
      const ln = draftLines[i];
      const acct = accountMap.get(ln.accountId);
      if (!acct) {
        parseErrors.push(`Line ${i + 1}: select an account`);
        continue;
      }
      if (!ln.amountInput.trim()) {
        parseErrors.push(`Line ${i + 1}: amount required`);
        continue;
      }
      try {
        const minor =
          entryMode === 'major'
            ? parseMajorToMinor(ln.amountInput, acct.currency)
            : parseMinorExact(ln.amountInput);
        parsedLines.push({
          accountId: acct.id,
          currency: acct.currency,
          amountMinor: minor,
          ...(ln.memo.trim() ? { memo: ln.memo.trim() } : {}),
        });
        const cur = sums.get(acct.currency) ?? { count: 0, sum: BigInt(0) };
        sums.set(acct.currency, { count: cur.count + 1, sum: cur.sum + BigInt(minor) });
      } catch (err) {
        parseErrors.push(`Line ${i + 1}: ${errorMessage(err)}`);
      }
    }

    const currencyChecks = [...sums.entries()].map(([currency, stats]) => ({
      currency,
      count: stats.count,
      netMinor: stats.sum.toString(),
      balanced: stats.count >= 2 && stats.sum === BigInt(0),
    }));

    const ready =
      parseErrors.length === 0 &&
      parsedLines.length >= 2 &&
      currencyChecks.length > 0 &&
      currencyChecks.every((c) => c.balanced);

    return { parsedLines, parseErrors, currencyChecks, ready };
  }, [draftLines, accountMap, entryMode]);

  const getDraftPayload = useCallback(() => {
    if (!draftPreview.ready) return null;
    const key = idempotencyKey.trim() || makeUuid();
    return {
      path: '/api/journals',
      body: JSON.stringify({
        entryDate,
        description: entryDesc.trim(),
        idempotencyKey: key,
        lines: draftPreview.parsedLines,
      }),
      description: entryDesc.trim() || `Journal entry ${entryDate}`,
      idempotencyKey: key,
    };
  }, [draftPreview, entryDate, entryDesc, idempotencyKey]);

  const handlePostJournal = async (e: FormEvent) => {
    e.preventDefault();
    setPostMsg(null);
    if (!draftPreview.ready) {
      setPostMsg({ kind: 'err', text: draftPreview.parseErrors[0] ?? 'Entry must balance to zero per currency.' });
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      try {
        const payload = getDraftPayload();
        if (!payload) {
          setPostMsg({ kind: 'err', text: 'Complete valid balanced entry before saving.' });
          return;
        }
        await enqueueDraft({
          id: makeUuid(),
          method: 'POST',
          path: payload.path,
          body: payload.body,
          idempotencyKey: payload.idempotencyKey,
          description: payload.description,
        });
        setPostMsg({ kind: 'ok', text: 'Browser is offline. Draft auto-queued to IndexedDB offline queue.' });
        setEntryDesc('');
        setIdempotencyKey(makeUuid());
        setDraftLines(makeEmptyLines(accounts));
        return;
      } catch (err) {
        setPostMsg({ kind: 'err', text: errorMessage(err) });
        return;
      }
    }
    setPosting(true);
    try {
      const res = await createJournal({
        entryDate,
        description: entryDesc.trim(),
        idempotencyKey: idempotencyKey.trim() || undefined,
        lines: draftPreview.parsedLines,
      });
      setPostMsg({
        kind: 'ok',
        text: res.replayed
          ? `Idempotent replay matched existing entry ${shortHash(res.entry.id)}.`
          : `Posted entry ${shortHash(res.entry.id)}.`,
      });
      setEntryDesc('');
      setIdempotencyKey(makeUuid());
      setDraftLines(makeEmptyLines(accounts));
      await loadJournals();
      onDataChanged();
    } catch (err) {
      setPostMsg({ kind: 'err', text: errorMessage(err) });
    } finally {
      setPosting(false);
    }
  };

  const handleReverse = async (originalId: string) => {
    setJError(null);
    setRevBusy(true);
    try {
      const res = await reverseJournal(originalId, {
        entryDate: revDate,
        description: revDesc.trim() || undefined,
      });
      setReversingId(null);
      setRevDesc('');
      setPostMsg({ kind: 'ok', text: `Posted reversal ${shortHash(res.entry.id)}.` });
      await loadJournals();
      onDataChanged();
    } catch (err) {
      setJError(errorMessage(err));
    } finally {
      setRevBusy(false);
    }
  };

  return (
    <div className="tab-stack">
      <div className="two-col-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Fiscal Periods</h2>
              <p className="muted">Locked periods are permanently immutable.</p>
            </div>
            {!canManagePeriods && <span className="pill pill-neutral">Owner only to edit</span>}
          </div>

          {canManagePeriods && (
            <form onSubmit={handleCreatePeriod} className="inline-form">
              <label className="field-compact">
                <span>Start</span>
                <input type="date" required value={pStart} onChange={(e) => setPStart(e.target.value)} />
              </label>
              <label className="field-compact">
                <span>End</span>
                <input type="date" required value={pEnd} onChange={(e) => setPEnd(e.target.value)} />
              </label>
              <button type="submit" className="btn btn-primary btn-sm">Open Period</button>
            </form>
          )}

          {periodMsg && (
            <div className={periodMsg.kind === 'ok' ? 'alert alert-ok' : 'alert alert-error'}>{periodMsg.text}</div>
          )}

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Range</th>
                  <th>Status</th>
                  {canManagePeriods && <th className="num">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {periods.length === 0 ? (
                  <tr><td colSpan={canManagePeriods ? 3 : 2} className="muted">No fiscal periods created yet.</td></tr>
                ) : (
                  periods.map((p) => (
                    <tr key={p.id}>
                      <td className="mono">{p.startDate} → {p.endDate}</td>
                      <td>
                        <span className={
                          p.status === 'open' ? 'pill pill-ok' : p.status === 'closed' ? 'pill pill-warn' : 'pill pill-err'
                        }>
                          {p.status}
                        </span>
                      </td>
                      {canManagePeriods && (
                        <td className="num">
                          <div className="row-actions">
                            {p.status === 'open' && (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleTransitionPeriod(p.id, 'closed')}>
                                Close
                              </button>
                            )}
                            {p.status === 'closed' && (
                              <>
                                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleTransitionPeriod(p.id, 'open')}>
                                  Reopen
                                </button>
                                {confirmLockId === p.id ? (
                                  <>
                                    <button type="button" className="btn btn-danger btn-sm" onClick={() => void handleTransitionPeriod(p.id, 'locked')}>
                                      Confirm Lock
                                    </button>
                                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmLockId(null)}>
                                      Cancel
                                    </button>
                                  </>
                                ) : (
                                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmLockId(p.id)}>
                                    Lock
                                  </button>
                                )}
                              </>
                            )}
                            {p.status === 'locked' && <span className="muted tiny-note">Immutable</span>}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Chart of Accounts</h2>
              <p className="muted">Fixed currency per account prevents cross-currency drift.</p>
            </div>
            {!canPost && <span className="pill pill-neutral">Read-only role</span>}
          </div>

          {canPost && (
            <form onSubmit={handleCreateAccount} className="inline-form">
              <label className="field-compact field-w-sm">
                <span>Code</span>
                <input type="text" required maxLength={32} placeholder="1000" value={aCode} onChange={(e) => setACode(e.target.value)} />
              </label>
              <label className="field-compact field-grow">
                <span>Name</span>
                <input type="text" required maxLength={160} placeholder="Operating Cash" value={aName} onChange={(e) => setAName(e.target.value)} />
              </label>
              <label className="field-compact">
                <span>Type</span>
                <select value={aType} onChange={(e) => setAType(e.target.value as AccountType)}>
                  <option value="asset">asset</option>
                  <option value="liability">liability</option>
                  <option value="equity">equity</option>
                  <option value="revenue">revenue</option>
                  <option value="expense">expense</option>
                </select>
              </label>
              <label className="field-compact field-w-xs">
                <span>CCY</span>
                <input type="text" required maxLength={3} minLength={3} value={aCurrency} onChange={(e) => setACurrency(e.target.value.toUpperCase())} />
              </label>
              <button type="submit" className="btn btn-primary btn-sm">Add</button>
            </form>
          )}

          {accountMsg && (
            <div className={accountMsg.kind === 'ok' ? 'alert alert-ok' : 'alert alert-error'}>{accountMsg.text}</div>
          )}

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Name</th>
                  <th>Type</th>
                  <th>CCY</th>
                  <th>State</th>
                  {canPost && <th className="num">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {accounts.length === 0 ? (
                  <tr><td colSpan={canPost ? 6 : 5} className="muted">No accounts yet.</td></tr>
                ) : (
                  accounts.map((a) => (
                    <tr key={a.id}>
                      <td className="mono">{a.code}</td>
                      <td>
                        {editingAcctId === a.id ? (
                          <div className="row-actions">
                            <input type="text" value={editingAcctName} onChange={(e) => setEditingAcctName(e.target.value)} />
                            <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleSaveAccountName(a.id)}>Save</button>
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditingAcctId(null)}>Cancel</button>
                          </div>
                        ) : (
                          a.name
                        )}
                      </td>
                      <td><span className="pill pill-neutral">{a.accountType}</span></td>
                      <td className="mono">{a.currency}</td>
                      <td><span className={a.isActive ? 'pill pill-ok' : 'pill pill-neutral'}>{a.isActive ? 'active' : 'inactive'}</span></td>
                      {canPost && (
                        <td className="num">
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => { setEditingAcctId(a.id); setEditingAcctName(a.name); }}
                            >
                              Rename
                            </button>
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleToggleAccount(a)}>
                              {a.isActive ? 'Deactivate' : 'Activate'}
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {canPost && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Post Double-Entry Journal</h2>
              <p className="muted">Positive = debit, negative = credit. Each currency must sum to exactly 0.</p>
            </div>
            <div className="segmented-tabs">
              <button type="button" className={entryMode === 'major' ? 'seg-btn active' : 'seg-btn'} onClick={() => setEntryMode('major')}>
                Major Units (12.34)
              </button>
              <button type="button" className={entryMode === 'minor' ? 'seg-btn active' : 'seg-btn'} onClick={() => setEntryMode('minor')}>
                Minor BIGINT (1234)
              </button>
            </div>
          </div>

          <form onSubmit={handlePostJournal} className="stack-form">
            <div className="form-row-3">
              <label className="field">
                <span>Entry Date</span>
                <input type="date" required value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
              </label>
              <label className="field">
                <span>Description</span>
                <input type="text" required maxLength={400} placeholder="Client invoice #1042" value={entryDesc} onChange={(e) => setEntryDesc(e.target.value)} />
              </label>
              <label className="field">
                <span>Idempotency Key</span>
                <div className="input-with-btn">
                  <input type="text" maxLength={128} value={idempotencyKey} onChange={(e) => setIdempotencyKey(e.target.value)} className="mono" />
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setIdempotencyKey(makeUuid())}>New</button>
                </div>
              </label>
            </div>

            <div className="lines-editor">
              {draftLines.map((ln, idx) => {
                const acct = accountMap.get(ln.accountId);
                const exp = acct ? currencyExponent(acct.currency) : 2;
                return (
                  <div key={ln.key} className="line-row">
                    <span className="line-index mono">#{idx + 1}</span>
                    <select
                      value={ln.accountId}
                      onChange={(e) =>
                        setDraftLines((prev) => prev.map((x) => (x.key === ln.key ? { ...x, accountId: e.target.value } : x)))
                      }
                    >
                      <option value="">Select account...</option>
                      {accounts.filter((a) => a.isActive).map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.code} · {a.name} ({a.currency})
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="mono"
                      placeholder={entryMode === 'major' ? (exp === 0 ? '500 or -500' : '100.00 or -100.00') : '10000 or -10000'}
                      value={ln.amountInput}
                      onChange={(e) =>
                        setDraftLines((prev) => prev.map((x) => (x.key === ln.key ? { ...x, amountInput: e.target.value } : x)))
                      }
                    />
                    <input
                      type="text"
                      placeholder="Memo (optional)"
                      maxLength={240}
                      value={ln.memo}
                      onChange={(e) =>
                        setDraftLines((prev) => prev.map((x) => (x.key === ln.key ? { ...x, memo: e.target.value } : x)))
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={draftLines.length <= 2}
                      onClick={() => setDraftLines((prev) => prev.filter((x) => x.key !== ln.key))}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="post-footer">
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    setDraftLines((prev) => [...prev, { key: makeUuid(), accountId: accounts[0]?.id ?? '', amountInput: '', memo: '' }])
                  }
                >
                  + Add Line
                </button>
                {draftPreview.currencyChecks.map((c) => (
                  <span key={c.currency} className={c.balanced ? 'pill pill-ok mono' : 'pill pill-err mono'}>
                    {c.currency} net: {formatMinor(c.netMinor, c.currency)}
                  </span>
                ))}
              </div>
              <button type="submit" className="btn btn-primary" disabled={posting || !draftPreview.ready}>
                {posting ? 'Posting...' : 'Post Journal Entry'}
              </button>
            </div>

            {postMsg && (
              <div className={postMsg.kind === 'ok' ? 'alert alert-ok' : 'alert alert-error'}>{postMsg.text}</div>
            )}
          </form>
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Journal Entries</h2>
            <p className="muted">Append-only entries. Corrections use linked reversal entries.</p>
          </div>
          <div className="toolbar">
            <input type="date" aria-label="From date" value={jFrom} onChange={(e) => setJFrom(e.target.value)} />
            <input type="date" aria-label="To date" value={jTo} onChange={(e) => setJTo(e.target.value)} />
            <select aria-label="Status filter" value={jStatus} onChange={(e) => setJStatus(e.target.value as JournalStatus | '')}>
              <option value="">All statuses</option>
              <option value="posted">posted</option>
              <option value="void_reversal">void_reversal</option>
            </select>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadJournals()}>
              Filter
            </button>
          </div>
        </div>

        {jError && <div className="alert alert-error">{jError}</div>}

        {jLoading ? (
          <p className="muted">Loading journals...</p>
        ) : entries.length === 0 ? (
          <p className="muted">No journal entries found for this filter.</p>
        ) : (
          <div className="journal-list">
            {entries.map((entry) => {
              const isExpanded = expandedEntryId === entry.id;
              const isReversed = reversedOriginals.has(entry.id);
              const isReversal = entry.status === 'void_reversal';
              return (
                <div key={entry.id} className="journal-card">
                  <div className="journal-card-head">
                    <div className="journal-head-main">
                      <span className="mono">{entry.entryDate}</span>
                      <strong>{entry.description}</strong>
                      <span className={isReversal ? 'pill pill-warn' : 'pill pill-ok'}>{entry.status}</span>
                      {isReversed && <span className="pill pill-neutral">reversed</span>}
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setExpandedEntryId(isExpanded ? null : entry.id)}
                      >
                        {isExpanded ? 'Hide Lines' : `View (${entry.lines.length})`}
                      </button>
                      {canPost && !isReversal && !isReversed && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => { setReversingId(reversingId === entry.id ? null : entry.id); setRevDate(entry.entryDate); }}
                        >
                          Reverse
                        </button>
                      )}
                    </div>
                  </div>

                  {reversingId === entry.id && (
                    <div className="reverse-box">
                      <label className="field-compact">
                        <span>Reversal Date</span>
                        <input type="date" value={revDate} onChange={(e) => setRevDate(e.target.value)} />
                      </label>
                      <label className="field-compact field-grow">
                        <span>Reason / Description (optional)</span>
                        <input type="text" placeholder={`Reversal of ${shortHash(entry.id)}`} value={revDesc} onChange={(e) => setRevDesc(e.target.value)} />
                      </label>
                      <button type="button" className="btn btn-danger btn-sm" disabled={revBusy} onClick={() => void handleReverse(entry.id)}>
                        {revBusy ? 'Reversing...' : 'Confirm Reversal'}
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReversingId(null)}>
                        Cancel
                      </button>
                    </div>
                  )}

                  {isExpanded && (
                    <div className="journal-detail">
                      <div className="meta-strip mono">
                        <span>ID: {entry.id}</span>
                        <span>By: {entry.createdBy}</span>
                        <span>Created: {formatDateTime(entry.createdAt)}</span>
                        {entry.reversalOfEntryId && <span>Reversal of: {entry.reversalOfEntryId}</span>}
                      </div>
                      <div className="table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Account</th>
                              <th>CCY</th>
                              <th className="num">Amount</th>
                              <th className="num">Raw Minor</th>
                              <th>Memo</th>
                            </tr>
                          </thead>
                          <tbody>
                            {entry.lines.map((ln) => {
                              const acct = accountMap.get(ln.accountId);
                              return (
                                <tr key={ln.id}>
                                  <td>{acct ? `${acct.code} · ${acct.name}` : shortHash(ln.accountId)}</td>
                                  <td className="mono">{ln.currency}</td>
                                  <td className={ln.amountMinor.startsWith('-') ? 'num mono amt-neg' : 'num mono amt-pos'}>
                                    {formatMinor(ln.amountMinor, ln.currency)}
                                  </td>
                                  <td className="num mono muted">{ln.amountMinor}</td>
                                  <td className="muted">{ln.memo ?? '—'}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <OfflineQueuePanel
        getDraftPayload={getDraftPayload}
        onDraftQueued={() => {
          setEntryDesc('');
          setIdempotencyKey(makeUuid());
          setDraftLines(makeEmptyLines(accounts));
        }}
        onReplayed={() => { void loadJournals(); onDataChanged(); }}
      />
    </div>
  );
}