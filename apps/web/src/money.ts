const MIN_BIGINT = BigInt('-9223372036854775808');
const MAX_BIGINT = BigInt('9223372036854775807');

const ZERO_DECIMAL_CURRENCIES = new Set([
  'JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'PYG', 'RWF',
  'BIF', 'DJF', 'GNF', 'KMF', 'VUV', 'XAF', 'XOF', 'XPF',
]);

const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND',
]);

const MAJOR_RE = /^([+-]?)(?:(\d+)(?:\.(\d+))?|\.(\d+))$/;
const MINOR_RE = /^-?[1-9]\d*$/;

export function currencyExponent(currency: string): number {
  const code = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

function addCommas(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatMinor(amountMinor: string, currency: string): string {
  const cleaned = amountMinor.trim();
  if (!/^-?\d+$/.test(cleaned)) return amountMinor;
  const val = BigInt(cleaned);
  const negative = val < BigInt(0);
  const absStr = (negative ? -val : val).toString();
  const exp = currencyExponent(currency);
  const sign = negative ? '-' : '';
  if (exp === 0) {
    return `${sign}${addCommas(absStr)}`;
  }
  const padded = absStr.padStart(exp + 1, '0');
  const intPart = padded.slice(0, padded.length - exp);
  const fracPart = padded.slice(padded.length - exp);
  return `${sign}${addCommas(intPart)}.${fracPart}`;
}

export function parseMajorToMinor(input: string, currency: string): string {
  const raw = input.trim().replace(/,/g, '');
  if (!raw) throw new Error('Amount is required');
  if (raw.length > 64) throw new Error('Amount is too long');
  const match = MAJOR_RE.exec(raw);
  if (!match) throw new Error('Enter a valid signed decimal amount');
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2] ?? '0';
  const rawFrac = match[3] ?? match[4] ?? '';
  const trimmedFrac = rawFrac.replace(/0+$/, '');
  const exp = currencyExponent(currency);
  if (trimmedFrac.length > exp) {
    throw new Error(`${currency} accepts at most ${exp} decimal place(s)`);
  }
  const paddedFrac = trimmedFrac.padEnd(exp, '0');
  const combined = `${sign}${intPart}${paddedFrac}`.replace(/^-?0+/, '') || '0';
  const parsed = BigInt(combined);
  if (parsed === BigInt(0)) throw new Error('Amount cannot be zero');
  if (parsed < MIN_BIGINT || parsed > MAX_BIGINT) {
    throw new Error('Amount exceeds signed 64-bit BIGINT range');
  }
  return parsed.toString();
}

export function parseMinorExact(input: string): string {
  const raw = input.trim().replace(/,/g, '');
  if (!MINOR_RE.test(raw)) {
    throw new Error('Enter a non-zero integer in minor units');
  }
  const parsed = BigInt(raw);
  if (parsed < MIN_BIGINT || parsed > MAX_BIGINT) {
    throw new Error('Amount exceeds signed 64-bit BIGINT range');
  }
  return parsed.toString();
}

export function shortHash(hash: string): string {
  if (hash.length <= 16) return hash;
  return `${hash.slice(0, 10)}...${hash.slice(-8)}`;
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}