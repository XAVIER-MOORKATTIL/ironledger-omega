export type UserRole = 'owner' | 'accountant' | 'auditor';
export type PeriodStatus = 'open' | 'closed' | 'locked';
export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type JournalStatus = 'posted' | 'void_reversal';
export type OutboxStatus = 'pending' | 'dispatched' | 'dead_letter';
export type TabId = 'overview' | 'ledger' | 'intake' | 'forensics' | 'audit' | 'analytics' | 'dsa';

export interface DepStatus {
  ok: boolean;
  reason?: string;
}

export interface HealthzResponse {
  ok: boolean;
  uptime_s: number;
  mem_rss_mb: number;
}

export interface ReadyzResponse {
  postgres: DepStatus;
  mongo: DepStatus;
  worker: DepStatus;
}

export interface AuthSession {
  tenantId: string;
  userId: string;
  email: string;
  role: UserRole;
  tenantSlug?: string;
  tenantName?: string;
}

export interface AuthLoginResponse {
  tenant: { id: string; slug: string; name: string };
  user: { id: string; email: string; role: UserRole };
}

export interface Period {
  id: string;
  startDate: string;
  endDate: string;
  status: PeriodStatus;
  closedAt: string | null;
  closedBy: string | null;
  createdAt: string;
}

export interface Account {
  id: string;
  code: string;
  name: string;
  accountType: AccountType;
  currency: string;
  isActive: boolean;
  createdAt: string;
}

export interface JournalLine {
  id: string;
  accountId: string;
  currency: string;
  amountMinor: string;
  memo: string | null;
  createdAt: string;
}

export interface JournalEntry {
  id: string;
  entryDate: string;
  description: string;
  sourceIntakeId: string | null;
  idempotencyKey: string | null;
  status: JournalStatus;
  reversalOfEntryId: string | null;
  createdBy: string;
  createdAt: string;
  lines: JournalLine[];
}

export interface TrialBalanceCurrencyTotal {
  currency: string;
  debitMinor: string;
  creditMinor: string;
  netMinor: string;
  balanced: boolean;
}

export interface TrialBalanceAccount {
  accountId: string;
  code: string;
  name: string;
  accountType: AccountType;
  currency: string;
  debitMinor: string;
  creditMinor: string;
  netMinor: string;
  lineCount: string;
}

export interface TrialBalanceResponse {
  asOf: string | null;
  allBalanced: boolean;
  totalsByCurrency: TrialBalanceCurrencyTotal[];
  accounts: TrialBalanceAccount[];
}

export interface AuditEvent {
  seq: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
  createdAt: string;
  createdAtUtc: string;
}

export type AuditVerifyResult =
  | { valid: true; eventCount: string; lastSeq: string; headHash: string }
  | { valid: false; brokenAtSeq: string; reason: string; checkedCount: string };

export interface OutboxEvent {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  status: OutboxStatus;
  attempts: number;
  availableAt: string;
  dispatchedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface WorkerMetrics {
  pythonVersion?: string;
  vmRssKb?: string | null;
  vmHwmKb?: string | null;
}

export interface IntakeWarning {
  code: string;
  row?: number;
  col?: number;
  detail?: string;
}

export interface IntakeRow {
  rowNumber: number;
  entryDate: string;
  currency: string;
  amountMinor: string;
  description: string;
  accountCode: string | null;
  reference: string | null;
  fingerprint: string;
  duplicateInBatch: boolean;
  formulaRisk: boolean;
}

export interface IntakeParseResponse {
  ok: boolean;
  intakeId: string;
  sha256: string;
  format: string;
  filename: string;
  rowCount: number;
  skippedRows: number;
  currencyTotals: Record<string, string>;
  duplicateFingerprints: string[];
  formulaRiskCount: number;
  warningCount: number;
  warnings: IntakeWarning[];
  rows: IntakeRow[];
  workerMetrics?: WorkerMetrics;
}

export interface MatchedExactItem {
  statementRowNumber: number;
  ledgerLineId: string;
  ledgerEntryId: string;
  entryDate: string;
  amountMinor: string;
  dateDiffDays: number;
}

export interface MatchedWindowItem {
  statementRowNumber: number;
  statementDate: string;
  ledgerLineId: string;
  ledgerEntryId: string;
  ledgerDate: string;
  amountMinor: string;
  dateDiffDays: number;
}

export interface UnmatchedLedgerItem {
  lineId: string;
  entryId: string;
  entryDate: string;
  amountMinor: string;
  description: string;
}

export interface ReconcileResponse {
  account: { id: string; code: string; name: string; currency: string };
  fromDate: string | null;
  toDate: string | null;
  ok: boolean;
  intakeId: string;
  currency: string;
  toleranceDays: number;
  reconciled: boolean;
  statementNetMinor: string;
  ledgerNetMinor: string;
  varianceMinor: string;
  counts: {
    statementRows: number;
    ledgerLines: number;
    matchedExact: number;
    matchedDateWindow: number;
    unmatchedStatement: number;
    unmatchedLedger: number;
    currencyMismatches: number;
  };
  matchedExact: MatchedExactItem[];
  matchedDateWindow: MatchedWindowItem[];
  unmatchedStatement: IntakeRow[];
  unmatchedLedger: UnmatchedLedgerItem[];
  currencyMismatches: IntakeRow[];
  formulaRiskCount: number;
  warnings: IntakeWarning[];
  workerMetrics?: WorkerMetrics;
}

export interface BenfordDigit {
  digit: number;
  observed: number;
  expected?: string;
  observedPct?: string;
  expectedPct: string;
}

export interface DuplicateItem {
  entryDate: string;
  accountId: string;
  currency: string;
  absAmountMinor: string;
  entryIds: string[];
  occurrences: number;
}

export interface ForensicsScanResponse {
  fromDate: string | null;
  toDate: string | null;
  entriesTruncated: boolean;
  auditTruncated: boolean;
  ok: boolean;
  balanceCheck: {
    valid: boolean;
    checkedEntries: number;
    unbalancedCount: number;
    unbalancedEntries: Array<{ entryId: string; currency?: string; reason: string; netMinor?: string }>;
  };
  auditChain: AuditVerifyResult | null;
  benford: {
    status: 'ok' | 'insufficient_sample';
    sampleSize: number;
    expectedMinSample: number;
    chiSquare: string | null;
    criticalValues: { p05: string; p01: string; p001: string };
    flagged: boolean;
    significance: string;
    digits: BenfordDigit[];
  };
  duplicates: DuplicateItem[];
  duplicateCount: number;
  roundAmounts: {
    postedLineCount: number;
    divisibleBy10000: number;
    ratioDivisibleBy10000: string;
    divisibleBy100000: number;
    ratioDivisibleBy100000: string;
  };
  workerMetrics?: WorkerMetrics;
}