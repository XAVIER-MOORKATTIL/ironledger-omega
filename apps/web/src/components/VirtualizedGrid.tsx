import { useCallback, useEffect, useRef, useState, useLayoutEffect } from 'react';
import { formatMinor } from '../money';

const ROW_HEIGHT = 36;
const OVERSCAN = 6;
const TOTAL_ROWS = 100000;

interface GridRowData {
  seq: number;
  action: string;
  actor: string;
  entityType: string;
  entityId: string;
  amountMinor: string;
  currency: string;
  timestamp: string;
}

function getDeterministicRow(index: number): GridRowData {
  const actions = ['JOURNAL_POST', 'PERIOD_CLOSE', 'ACCOUNT_CREATE', 'AUDIT_VERIFY', 'OUTBOX_DISPATCH'];
  const actors = ['owner@ironledger.test', 'accountant@ironledger.test', 'auditor@ironledger.test', 'system@ironledger.internal'];
  const entities = ['journal_entry', 'fiscal_period', 'ledger_account', 'audit_event'];
  const currencies = ['USD', 'EUR', 'GBP', 'CAD', 'JPY'];

  const action = actions[index % actions.length];
  const actor = actors[index % actors.length];
  const entityType = entities[index % entities.length];
  const entityId = `ent-${(index * 17).toString(16).padStart(8, '0')}`;
  const currency = currencies[index % currencies.length];
  const amountMinor = ((index * 13579) % 10000000 - 5000000).toString();
  const timestamp = new Date(1704067200000 + index * 60000).toISOString();

  return {
    seq: index,
    action,
    actor,
    entityType,
    entityId,
    amountMinor,
    currency,
    timestamp,
  };
}

export default function VirtualizedGrid() {
  const [scrollTop, setScrollTop] = useState(0);
  const [jumpInput, setJumpInput] = useState('0');
  const [jumpMsg, setJumpMsg] = useState<string | null>(null);

  const viewportRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);

  const visibleCount = Math.ceil(432 / ROW_HEIGHT) + OVERSCAN * 2;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(TOTAL_ROWS, startIndex + visibleCount);

  useLayoutEffect(() => {
    if (spacerRef.current) {
      spacerRef.current.style.height = `${TOTAL_ROWS * ROW_HEIGHT}px`;
    }
  }, []);

  useLayoutEffect(() => {
    if (windowRef.current) {
      const offsetY = startIndex * ROW_HEIGHT;
      windowRef.current.style.transform = `translateY(${offsetY}px)`;
    }
  }, [startIndex]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  };

  const handleJump = (e: React.FormEvent) => {
    e.preventDefault();
    setJumpMsg(null);
    const target = parseInt(jumpInput, 10);
    if (Number.isNaN(target) || target < 0 || target >= TOTAL_ROWS) {
      setJumpMsg(`Enter a valid row index between 0 and ${TOTAL_ROWS - 1}`);
      return;
    }
    if (viewportRef.current) {
      viewportRef.current.scrollTop = target * ROW_HEIGHT;
      setScrollTop(target * ROW_HEIGHT);
      setJumpMsg(`Jumped to row ${target}`);
    }
  };

  const renderedRows = [];
  for (let i = startIndex; i < endIndex; i++) {
    const row = getDeterministicRow(i);
    const isNeg = row.amountMinor.startsWith('-');
    renderedRows.push(
      <div key={i} className="virtual-row" data-testid="virtual-grid-row">
        <span className="mono tiny-note v-col-seq">#{row.seq}</span>
        <span className="pill pill-neutral mono v-col-action">{row.action}</span>
        <span className="v-col-actor">{row.actor}</span>
        <span className="mono tiny-note v-col-entity">{row.entityType}:{row.entityId.slice(0, 10)}...</span>
        <span className={`mono num v-col-amount ${isNeg ? 'amt-neg' : 'amt-pos'}`}>
          {formatMinor(row.amountMinor, row.currency)} {row.currency}
        </span>
        <span className="mono tiny-note muted v-col-time">{row.timestamp}</span>
      </div>
    );
  }

  return (
    <section className="panel" data-testid="virtual-grid-panel">
      <div className="panel-header">
        <div>
          <h2>100,000-Row Virtualized Scale Grid (Deterministic Minor-Unit Stress Fixture)</h2>
          <p className="muted">Zero float math, strict CSP style-src compliance, high-performance windowing (~24 rendered DOM nodes).</p>
        </div>
        <form onSubmit={handleJump} className="toolbar">
          <input
            type="number"
            min={0}
            max={TOTAL_ROWS - 1}
            value={jumpInput}
            onChange={(e) => setJumpInput(e.target.value)}
            className="field-w-sm mono"
            data-testid="virtual-grid-jump"
            aria-label="Jump to row index"
          />
          <button type="submit" className="btn btn-secondary btn-sm" data-testid="virtual-grid-jump-btn">
            Jump to Row
          </button>
          <span className="pill pill-neutral" data-testid="virtual-grid-meta">
            Rows {startIndex}–{endIndex} of {TOTAL_ROWS} (Rendered: {endIndex - startIndex})
          </span>
        </form>
      </div>

      {jumpMsg && <div className="alert alert-ok mb-sm">{jumpMsg}</div>}

      <div
        ref={viewportRef}
        className="virtual-viewport"
        data-testid="virtual-grid-viewport"
        onScroll={handleScroll}
      >
        <div ref={spacerRef} className="virtual-spacer" data-testid="virtual-grid-spacer">
          <div ref={windowRef} className="virtual-window" data-testid="virtual-grid-window">
            {renderedRows}
          </div>
        </div>
      </div>
    </section>
  );
}
