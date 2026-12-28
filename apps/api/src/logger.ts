const REDACTED_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'mongodb_uri',
  'database_url',
  'password',
  'secret',
  'token',
  'api_key',
]);

export function log(level: string, message: string, meta?: Record<string, unknown>): void {
  const redacted = meta ? redactRecord(meta) : {};
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, message, ...redacted }));
}

function redactRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redact(value);
    }
  }
  return out;
}

function redact(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => redact(item));
  return redactRecord(value as Record<string, unknown>);
}