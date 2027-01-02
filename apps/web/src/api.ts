import type {
  Account,
  AccountType,
  AuditEvent,
  AuditVerifyResult,
  AuthLoginResponse,
  AuthSession,
  ForensicsScanResponse,
  HealthzResponse,
  IntakeParseResponse,
  JournalEntry,
  JournalStatus,
  OutboxEvent,
  Period,
  PeriodStatus,
  ReadyzResponse,
  ReconcileResponse,
  TrialBalanceResponse,
} from './types';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;

  constructor(status: number, code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export async function sendJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, {
    ...options,
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errObj = parsed && typeof parsed === 'object' ? (parsed as { error?: unknown; detail?: unknown }) : null;
    const code = typeof errObj?.error === 'string' ? errObj.error : `http_${res.status}`;
    const detail = typeof errObj?.detail === 'string' ? errObj.detail : undefined;
    throw new ApiClientError(res.status, code, detail);
  }
  return parsed as T;
}

export async function requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  return sendJson<T>(path, options);
}

export async function getHealth(): Promise<HealthzResponse> {
  return requestJson<HealthzResponse>('/healthz');
}

export async function getReady(): Promise<{ status: number; data: ReadyzResponse }> {
  const res = await fetch('/readyz', { credentials: 'same-origin' });
  const data = (await res.json()) as ReadyzResponse;
  return { status: res.status, data };
}

export function authMe(): Promise<AuthSession> {
  return requestJson<AuthSession>('/api/auth/me');
}

export type AuthSessionProbe = { authenticated: true; session: AuthSession } | { authenticated: false };
export function authSession(): Promise<AuthSessionProbe> {
  return requestJson<AuthSessionProbe>('/api/auth/session');
}

export function authRegister(payload: {
  tenantSlug: string;
  tenantName: string;
  email: string;
  password: string;
}): Promise<AuthLoginResponse> {
  return requestJson<AuthLoginResponse>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function authLogin(payload: {
  tenantSlug: string;
  email: string;
  password: string;
}): Promise<AuthLoginResponse> {
  return requestJson<AuthLoginResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function authLogout(): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
}

export function listPeriods(): Promise<{ periods: Period[] }> {
  return requestJson<{ periods: Period[] }>('/api/periods');
}

export function createPeriod(payload: { startDate: string; endDate: string }): Promise<{ period: Period }> {
  return requestJson<{ period: Period }>('/api/periods', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function transitionPeriod(id: string, status: PeriodStatus): Promise<{ period: Period }> {
  return requestJson<{ period: Period }>(`/api/periods/${encodeURIComponent(id)}/transition`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

export function listAccounts(): Promise<{ accounts: Account[] }> {
  return requestJson<{ accounts: Account[] }>('/api/accounts');
}

export function createAccount(payload: {
  code: string;
  name: string;
  accountType: AccountType;
  currency: string;
}): Promise<{ account: Account }> {
  return requestJson<{ account: Account }>('/api/accounts', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateAccount(id: string, payload: { name?: string; isActive?: boolean }): Promise<{ account: Account }> {
  return requestJson<{ account: Account }>(`/api/accounts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function listJournals(params: {
  limit?: number;
  fromDate?: string;
  toDate?: string;
  status?: JournalStatus | '';
} = {}): Promise<{ entries: JournalEntry[] }> {
  const qs = new URLSearchParams();
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.fromDate) qs.set('fromDate', params.fromDate);
  if (params.toDate) qs.set('toDate', params.toDate);
  if (params.status) qs.set('status', params.status);
  const query = qs.toString();
  return requestJson<{ entries: JournalEntry[] }>(`/api/journals${query ? `?${query}` : ''}`);
}

export function createJournal(payload: {
  entryDate: string;
  description: string;
  sourceIntakeId?: string;
  idempotencyKey?: string;
  lines: Array<{ accountId: string; currency: string; amountMinor: string; memo?: string }>;
}): Promise<{ entry: JournalEntry; replayed: boolean }> {
  return requestJson<{ entry: JournalEntry; replayed: boolean }>('/api/journals', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function reverseJournal(
  id: string,
  payload: { entryDate: string; description?: string; idempotencyKey?: string }
): Promise<{ entry: JournalEntry; replayed: boolean }> {
  return requestJson<{ entry: JournalEntry; replayed: boolean }>(`/api/journals/${encodeURIComponent(id)}/reverse`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function getTrialBalance(asOf?: string): Promise<TrialBalanceResponse> {
  const qs = asOf ? `?asOf=${encodeURIComponent(asOf)}` : '';
  return requestJson<TrialBalanceResponse>(`/api/trial-balance${qs}`);
}

export function listAudit(limit = 50, afterSeq = '0'): Promise<{ events: AuditEvent[] }> {
  const qs = new URLSearchParams({ limit: String(limit), afterSeq });
  return requestJson<{ events: AuditEvent[] }>(`/api/audit?${qs.toString()}`);
}

export function verifyAudit(): Promise<AuditVerifyResult> {
  return requestJson<AuditVerifyResult>('/api/audit/verify');
}

export function listOutbox(limit = 50): Promise<{ events: OutboxEvent[] }> {
  return requestJson<{ events: OutboxEvent[] }>(`/api/outbox?limit=${limit}`);
}

export function dispatchOutbox(): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>('/api/outbox/dispatch', { method: 'POST' });
}

export interface StatementInput {
  filename: string;
  format?: 'csv' | 'xlsx';
  defaultCurrency?: string;
  amountMode?: 'auto' | 'major' | 'minor';
  contentBase64?: string;
  csvText?: string;
}

export function parseIntake(payload: StatementInput): Promise<IntakeParseResponse> {
  return requestJson<IntakeParseResponse>('/api/intake/parse', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function reconcileIntake(payload: {
  accountId: string;
  fromDate?: string;
  toDate?: string;
  toleranceDays: number;
  statement: StatementInput;
}): Promise<ReconcileResponse> {
  return requestJson<ReconcileResponse>('/api/intake/reconcile', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function runForensicsScan(params: {
  fromDate?: string;
  toDate?: string;
  includeAudit: boolean;
}): Promise<ForensicsScanResponse> {
  const qs = new URLSearchParams();
  if (params.fromDate) qs.set('fromDate', params.fromDate);
  if (params.toDate) qs.set('toDate', params.toDate);
  qs.set('includeAudit', params.includeAudit ? 'true' : 'false');
  return requestJson<ForensicsScanResponse>(`/api/forensics/scan?${qs.toString()}`);
}

export function runAnalyticsReport(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>('/api/analytics/report', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function runDsaAudit(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>('/api/analytics/dsa', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function verifyMerkleProof(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>('/api/analytics/merkle', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiClientError) {
    return err.detail ? `${err.code} — ${err.detail}` : err.code;
  }
  if (err instanceof Error) return err.message;
  return 'Unexpected error';
}
export function passkeyRegisterOptions(): Promise<{ options: unknown; challengeId: string }> {
  return sendJson<{ options: unknown; challengeId: string }>('/api/auth/passkey/register/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

export function passkeyRegisterVerify(payload: {
  challengeId: string;
  credential: unknown;
}): Promise<{ verified: boolean }> {
  return sendJson<{ verified: boolean }>('/api/auth/passkey/register/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function passkeyLoginOptions(payload: {
  tenantSlug: string;
  email: string;
}): Promise<{ options: unknown; challengeId: string }> {
  return sendJson<{ options: unknown; challengeId: string }>('/api/auth/passkey/login/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function passkeyLoginVerify(payload: {
  challengeId: string;
  credential: unknown;
}): Promise<{ user: { id: string; email: string; role: string } }> {
  return sendJson<{ user: { id: string; email: string; role: string } }>('/api/auth/passkey/login/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}