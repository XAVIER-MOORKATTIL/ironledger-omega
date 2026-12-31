import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { Request, Response } from 'express';

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE_NAME = 'ironledger_sid';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DUMMY_PASSWORD_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;
const MIN_BIGINT = BigInt('-9223372036854775808');
const MAX_BIGINT = BigInt('9223372036854775807');

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = (await scrypt(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  if (!/^[0-9a-f]{32}$/.test(salt) || !/^[0-9a-f]{128}$/.test(hashHex)) return false;
  const key = (await scrypt(password, salt, 64)) as Buffer;
  const hash = Buffer.from(hashHex, 'hex');
  if (key.length !== hash.length) return false;
  return crypto.timingSafeEqual(key, hash);
}

export async function verifyDummyPassword(password: string): Promise<void> {
  await verifyPassword(password, DUMMY_PASSWORD_HASH);
}

export function generateSessionToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(32).toString('base64url');
  return { raw, hash: hashToken(raw) };
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function getCookieOptions() {
  const isProdOrHttps = process.env.NODE_ENV === 'production' || process.env.APP_ORIGIN?.startsWith('https://');
  return {
    httpOnly: true,
    sameSite: 'strict' as const,
    path: '/',
    secure: !!isProdOrHttps,
  };
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE_NAME, token, {
    ...getCookieOptions(),
    maxAge: SESSION_TTL_MS,
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, getCookieOptions());
}

export function validateOrigin(req: Request): boolean {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const rawOrigin = req.headers.origin;
  if (!rawOrigin) return true;
  const origin = rawOrigin.replace(/\/$/, '');
  const configured = process.env.APP_ORIGIN?.replace(/\/$/, '');
  if (configured) return origin === configured;
  if (process.env.NODE_ENV === 'production') return false;
  const port = String(Number(process.env.PORT) || 10000);
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

export const parseNonEmptyString = (s: unknown, maxLen = 200): string => {
  if (typeof s !== 'string') throw new Error('invalid_input');
  const trimmed = s.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) throw new Error('invalid_input');
  return trimmed;
};

export const parseSlug = (s: unknown): string => {
  const slug = parseNonEmptyString(s, 64).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug)) throw new Error('invalid_slug');
  return slug;
};

export const parseEmail = (s: unknown): string => {
  const email = parseNonEmptyString(s, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('invalid_email');
  return email;
};

export const parsePassword = (s: unknown): string => {
  if (typeof s !== 'string' || s.length < 12 || s.length > 256) throw new Error('invalid_password');
  return s;
};

export const parseLoginPassword = (s: unknown): string => {
  if (typeof s !== 'string' || s.length === 0 || s.length > 256) throw new Error('invalid_password');
  return s;
};

export const isUuid = (s: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);

export const parseMinorUnits = (value: unknown): string => {
  if (typeof value !== 'string' || !/^-?[1-9]\d*$/.test(value)) {
    throw new Error('invalid_amount');
  }
  const parsed = BigInt(value);
  if (parsed < MIN_BIGINT || parsed > MAX_BIGINT) {
    throw new Error('invalid_amount');
  }
  return value;
};