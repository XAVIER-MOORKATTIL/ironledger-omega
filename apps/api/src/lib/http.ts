import type { NextFunction, Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { isUuid, validateOrigin } from './security.js';

export const ZERO_HASH = '0'.repeat(64);
export const MIN_BIGINT = BigInt('-9223372036854775808');
export const MAX_BIGINT = BigInt('9223372036854775807');

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ACCOUNT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const ACCOUNT_TYPES = new Set(['asset', 'liability', 'equity', 'revenue', 'expense']);
const PERIOD_STATUSES = new Set(['open', 'closed', 'locked']);

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type PeriodStatus = 'open' | 'closed' | 'locked';

export interface AuditEventInput {
  tenantId: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
}

export interface OutboxEventInput {
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function getPgErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function getPgErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : '';
}

export function checkOrigin(req: Request, res: Response, next: NextFunction): void {
  if (!validateOrigin(req)) {
    res.status(403).json({ error: 'invalid_origin' });
    return;
  }
  next();
}

export function getQueryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function parseUuidParam(value: unknown, code = 'invalid_id'): string {
  if (typeof value !== 'string') throw new ApiError(400, code);
  const normalized = value.toLowerCase();
  if (!isUuid(normalized)) throw new ApiError(400, code);
  return normalized;
}

export function parseText(value: unknown, maxLen: number, code = 'invalid_input'): string {
  if (typeof value !== 'string') throw new ApiError(400, code);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) throw new ApiError(400, code);
  return trimmed;
}

export function parseOptionalText(value: unknown, maxLen: number, code = 'invalid_input'): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ApiError(400, code);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLen) throw new ApiError(400, code);
  return trimmed;
}

export function parseIsoDate(value: unknown, code = 'invalid_date'): string {
  if (typeof value !== 'string') throw new ApiError(400, code);
  const match = ISO_DATE_RE.exec(value);
  if (!match) throw new ApiError(400, code);
  const year = parseInt(match[1] ?? '', 10);
  const month = parseInt(match[2] ?? '', 10);
  const day = parseInt(match[3] ?? '', 10);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new ApiError(400, code);
  }
  return value;
}

export function parseCurrency(value: unknown): string {
  if (typeof value !== 'string') throw new ApiError(400, 'invalid_currency');
  const code = value.trim().toUpperCase();
  if (!CURRENCY_RE.test(code)) throw new ApiError(400, 'invalid_currency');
  return code;
}

export function parseAccountCode(value: unknown): string {
  const code = parseText(value, 32, 'invalid_account_code');
  if (!ACCOUNT_CODE_RE.test(code)) throw new ApiError(400, 'invalid_account_code');
  return code;
}

export function parseAccountType(value: unknown): AccountType {
  if (typeof value !== 'string' || !ACCOUNT_TYPES.has(value)) {
    throw new ApiError(400, 'invalid_account_type');
  }
  return value as AccountType;
}

export function parsePeriodStatus(value: unknown): PeriodStatus {
  if (typeof value !== 'string' || !PERIOD_STATUSES.has(value)) {
    throw new ApiError(400, 'invalid_period_status');
  }
  return value as PeriodStatus;
}

export function parseLimit(value: unknown, fallback: number, max: number): number {
  const raw = getQueryString(value);
  if (!raw) return fallback;
  if (!/^[1-9]\d{0,3}$/.test(raw)) throw new ApiError(400, 'invalid_limit');
  const parsed = parseInt(raw, 10);
  if (parsed < 1 || parsed > max) throw new ApiError(400, 'invalid_limit');
  return parsed;
}

export function parseNonNegativeBigIntParam(value: unknown, fallback: string, code = 'invalid_cursor'): string {
  const raw = getQueryString(value);
  if (!raw) return fallback;
  if (!/^\d{1,19}$/.test(raw)) throw new ApiError(400, code);
  const parsed = BigInt(raw);
  if (parsed < BigInt(0) || parsed > MAX_BIGINT) throw new ApiError(400, code);
  return parsed.toString();
}

export function extractIdempotencyKey(req: Request, bodyValue: unknown): string | null {
  const rawHeader = req.headers['idempotency-key'];
  const headerVal = typeof rawHeader === 'string' && rawHeader.trim().length > 0 ? rawHeader.trim() : null;
  const bodyVal = typeof bodyValue === 'string' && bodyValue.trim().length > 0 ? bodyValue.trim() : null;
  if (rawHeader !== undefined && typeof rawHeader !== 'string') {
    throw new ApiError(400, 'invalid_idempotency_key');
  }
  if (bodyValue !== undefined && bodyValue !== null && typeof bodyValue !== 'string') {
    throw new ApiError(400, 'invalid_idempotency_key');
  }
  if (headerVal && bodyVal && headerVal !== bodyVal) {
    throw new ApiError(400, 'idempotency_key_mismatch');
  }
  const key = headerVal ?? bodyVal;
  if (key && !IDEM_KEY_RE.test(key)) {
    throw new ApiError(400, 'invalid_idempotency_key');
  }
  return key;
}

export async function insertAuditEvent(client: PoolClient, params: AuditEventInput): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (tenant_id, seq, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash)
     VALUES ($1, 0, $2, $3, $4, $5, $6::jsonb, $7, 'pending')`,
    [
      params.tenantId,
      params.actor,
      params.action,
      params.entityType,
      params.entityId,
      JSON.stringify(params.payload),
      ZERO_HASH,
    ]
  );
}

export async function insertOutboxEvent(client: PoolClient, params: OutboxEventInput): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING id`,
    [
      params.tenantId,
      params.aggregateType,
      params.aggregateId,
      params.eventType,
      JSON.stringify(params.payload),
    ]
  );
  const row = rows[0];
  if (!row) throw new Error('outbox_insert_failed');
  return row.id;
}