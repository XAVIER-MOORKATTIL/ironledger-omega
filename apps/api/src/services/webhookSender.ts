import dns from 'node:dns/promises';
import net from 'node:net';
import https from 'node:https';
import http from 'node:http';
import { URL } from 'node:url';
import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTenantTx } from '../db/pg.js';

const BLOCKED_IPV4 = [
  { start: 0, end: 0x00ffffff }, { start: 0x0a000000, end: 0x0affffff },
  { start: 0x64400000, end: 0x647fffff }, { start: 0x7f000000, end: 0x7fffffff },
  { start: 0xa9fe0000, end: 0xa9feffff }, { start: 0xac100000, end: 0xac1fffff },
  { start: 0xc0000000, end: 0xc00000ff }, { start: 0xc0000200, end: 0xc00002ff },
  { start: 0xc0a80000, end: 0xc0a8ffff }, { start: 0xc6120000, end: 0xc613ffff },
  { start: 0xc6336400, end: 0xc63364ff }, { start: 0xcb007100, end: 0xcb0071ff },
  { start: 0xe0000000, end: 0xffffffff },
];

function isIpBlocked(ip: string): boolean {
  if (ip.includes('%')) return true; // reject IPv6 zone IDs outright
  const cleanIp = ip.toLowerCase();
  if (net.isIPv4(cleanIp)) {
    const octets = cleanIp.split('.').map(Number);
    const val = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    return BLOCKED_IPV4.some(r => val >= r.start && val <= r.end);
  }
  if (net.isIPv6(cleanIp)) {
    let normalized = cleanIp;
    const lastColon = normalized.lastIndexOf(':');
    const tail = normalized.slice(lastColon + 1);
    if (net.isIPv4(tail)) {
      const o = tail.split('.').map(Number);
      const hi = ((o[0] << 8) | o[1]).toString(16);
      const lo = ((o[2] << 8) | o[3]).toString(16);
      normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
    let expanded: string[];
    if (normalized.includes('::')) {
      const [left, right] = normalized.split('::');
      const leftParts = left ? left.split(':') : [];
      const rightParts = right ? right.split(':') : [];
      const missing = 8 - (leftParts.length + rightParts.length);
      if (missing < 0) return true;
      expanded = [...leftParts, ...Array(missing).fill('0'), ...rightParts];
    } else {
      expanded = normalized.split(':');
    }
    if (expanded.length !== 8) return true;
    const hex = expanded.map(h => parseInt(h, 16));
    if (hex.some(h => Number.isNaN(h) || h < 0 || h > 0xffff)) return true;

    if (hex.slice(0, 8).every(h => h === 0)) return true; // ::/128
    if (hex.slice(0, 7).every(h => h === 0) && hex[7] === 1) return true; // ::1
    if (hex[0] === 0x0100 && hex[1] === 0 && hex[2] === 0 && hex[3] === 0) return true; // 100::/64 (RFC 6666)
    if (hex[0] >= 0xfc00 && hex[0] <= 0xfdff) return true; // fc00::/7 (ULA, incl. fd00:ec2::254)
    if (hex[0] >= 0xfe80 && hex[0] <= 0xfebf) return true; // fe80::/10 (link-local)
    if (hex[0] >= 0xfec0 && hex[0] <= 0xfeff) return true; // fec0::/10 (deprecated site-local)
    if (hex[0] >= 0xff00 && hex[0] <= 0xffff) return true; // ff00::/8 (multicast)
    if (hex.slice(0, 6).every(h => h === 0)) return true; // ::/96 (IPv4-compatible)
    if (hex[0] === 0x0064 && hex[1] === 0xff9b && hex.slice(2, 6).every(h => h === 0)) return true; // 64:ff9b::/96 (NAT64)
    if (hex[0] === 0x0064 && hex[1] === 0xff9b && hex[2] === 1) return true; // 64:ff9b:1::/48 (RFC 8215)
    if (hex[0] === 0x2001 && hex[1] === 0x0000) return true; // 2001::/32 (Teredo)
    if (hex[0] === 0x2001 && hex[1] === 0x0db8) return true; // 2001:db8::/32 (documentation)
    if (hex[0] === 0x2002) return true; // 2002::/16 (6to4)
    if (hex.slice(0, 5).every(h => h === 0) && hex[5] === 0xffff) {
      const ipv4 = `${hex[6] >> 8}.${hex[6] & 0xff}.${hex[7] >> 8}.${hex[7] & 0xff}`;
      return isIpBlocked(ipv4);
    }
    return false;
  }
  return true; // fail closed
}
export async function validateUrlAndResolveIp(rawUrl: string): Promise<{ address: string; family: number; hostname: string; port: number; pathname: string; search: string; host: string }> {
  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password) throw new Error('ssrf_credentials_not_allowed');
  const isLoopbackTest = process.env.NODE_ENV === 'test' && process.env.ALLOW_LOOPBACK_TEST_WEBHOOKS === '1';
  if (parsed.protocol !== 'https:') {
    if (parsed.protocol === 'http:' && isLoopbackTest) {} else throw new Error('ssrf_invalid_protocol');
  }
  let hostname = parsed.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  const resolved = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!resolved || resolved.length === 0) throw new Error('ssrf_dns_lookup_failed');
  for (const addr of resolved) {
    if (isIpBlocked(addr.address)) {
        if (!isLoopbackTest || !['127.0.0.1', '::1', 'localhost'].includes(hostname)) throw new Error('ssrf_blocked_ip');
    }
  }
  return {
    address: resolved[0].address,
    family: resolved[0].family,
    hostname: parsed.hostname,
    port: parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80),
    pathname: parsed.pathname,
    search: parsed.search,
    host: parsed.host,
  };
}

export function encryptWebhookSecret(secret: string): string {
  const hexKey = process.env.WEBHOOK_ENCRYPTION_KEY;
  if (!hexKey || typeof hexKey !== 'string' || hexKey.length !== 64 || !/^[0-9a-fA-F]+$/.test(hexKey)) {
    throw new Error('webhook_encryption_not_configured');
  }
  const key = Buffer.from(hexKey, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptWebhookSecret(stored: string): string {
  if (!stored.startsWith('enc:v1:')) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('webhook_encryption_not_configured');
    }
    return stored;
  }
  const hexKey = process.env.WEBHOOK_ENCRYPTION_KEY;
  if (!hexKey || typeof hexKey !== 'string' || hexKey.length !== 64 || !/^[0-9a-fA-F]+$/.test(hexKey)) {
    throw new Error('webhook_encryption_not_configured');
  }
  const parts = stored.split(':');
  if (parts.length !== 5) throw new Error('invalid_encrypted_secret');
  const [, , ivHex, tagHex, ctHex] = parts;
  const key = Buffer.from(hexKey, 'hex');
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const ct = Buffer.from(ctHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ct), decipher.final()]);
  return decrypted.toString('utf8');
}

export async function sendSignedWebhook(
    endpointUrl: string, 
    secret: string, 
    payload: Record<string, unknown>,
    options?: { timeoutMs?: number; maxResponseBytes?: number; eventId?: string } | string
): Promise<{ status: number; body: string }> {
  const resolvedOpts = typeof options === 'string' ? { eventId: options } : options;
  const eventId = resolvedOpts?.eventId;
  const timeoutMs = resolvedOpts?.timeoutMs || 5000;
  const maxResponseBytes = resolvedOpts?.maxResponseBytes || 65536;

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const rawPayload = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawPayload}`).digest('hex');

  const validated = await validateUrlAndResolveIp(endpointUrl);
  const isHttps = new URL(endpointUrl).protocol === 'https:';
  const lib = isHttps ? https : http;
  
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(rawPayload),
    'X-IronLedger-Timestamp': timestamp,
    'X-IronLedger-Signature': signature,
    'Host': validated.host,
    'Accept-Encoding': 'identity',
    'User-Agent': 'IronLedger-Webhook/1.0',
  };
  if (eventId) {
    headers['X-IronLedger-Event-Id'] = eventId;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      finish(() => reject(new Error('webhook_timeout')));
      req.destroy();
    }, timeoutMs);

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const req = lib.request(
      {
        hostname: validated.address,
        port: validated.port,
        path: validated.pathname + validated.search,
        method: 'POST',
        headers,
        servername: (() => {
          const bare = validated.hostname.replace(/^\[|\]$/g, '');
          return !net.isIP(bare) ? bare : undefined;
        })(),
        rejectUnauthorized: true,
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
            req.destroy(new Error('ssrf_redirect_blocked'));
            return;
        }

        const chunks: Buffer[] = [];
        let bytesRead = 0;

        res.on('error', (err) => {
          finish(() => reject(err));
        });

        res.on('data', (chunk) => {
          if (settled) return;
          bytesRead += chunk.length;
          if (bytesRead > maxResponseBytes) {
            req.destroy(new Error('webhook_response_too_large'));
          } else {
            chunks.push(chunk);
          }
        });

        res.on('end', () => {
          if (settled) return;
          const body = Buffer.concat(chunks).toString('utf8');
          finish(() => resolve({ status: res.statusCode || 500, body }));
        });
      }
    );

    req.on('error', (err) => {
      finish(() => reject(err));
    });

    req.on('close', () => {
      if (!settled) {
        finish(() => reject(new Error('webhook_socket_closed')));
      }
    });

    req.write(rawPayload);
    req.end();
  });
}


export async function deliverWebhookWithBackoff(
    tenantId: string,
    endpointId: string,
    eventId: string,
    payload: Record<string, unknown>,
    opts?: { maxAttempts?: number; baseDelayMs?: number; timeoutMs?: number }
): Promise<{ delivered: boolean; status?: number; attempts: number; error?: string; dlqRecorded?: boolean; circuitOpen?: boolean; notFound?: boolean }> {
    const maxAttempts = opts?.maxAttempts ?? 3;
    const baseDelayMs = opts?.baseDelayMs ?? 250;
    const maxDelayMs = 5000;

    const preCheck = await withTenantTx(tenantId, async (client) => {
        const res = await client.query(
            'SELECT url, secret_encrypted, status, failure_count, next_probe_at FROM webhook_endpoints WHERE id = $1 AND tenant_id = $2',
            [endpointId, tenantId]
        );
        if (res.rowCount === 0) return { notFound: true };
        const row = res.rows[0];
        if (row.status === 'open' && row.next_probe_at && new Date(row.next_probe_at) > new Date()) {
            return { circuitOpen: true };
        }
        return {
            notFound: false,
            circuitOpen: false,
            url: row.url,
            secret_encrypted: row.secret_encrypted,
        };
    });

    if (preCheck.notFound) return { delivered: false, notFound: true, attempts: 0 };
    if (preCheck.circuitOpen) return { delivered: false, circuitOpen: true, attempts: 0 };

    const url = preCheck.url!;
    const secretEncrypted = preCheck.secret_encrypted!;
    const secret = decryptWebhookSecret(secretEncrypted);

    let attempts = 0;
    let lastError = '';
    let lastStatus: number | undefined;
    let delivered = false;

    while (attempts < maxAttempts) {
        attempts++;
        try {
            const res = await sendSignedWebhook(url, secret, payload, { timeoutMs: opts?.timeoutMs, eventId });
            lastStatus = res.status;
            if (res.status >= 200 && res.status < 300) {
                delivered = true;
                break;
            }
            if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
                lastError = `webhook_http_${res.status}`;
                if (attempts >= maxAttempts) break;
                const delay = Math.floor(Math.random() * Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempts - 1)));
                await new Promise(r => setTimeout(r, delay));
                continue;
            } else {
                lastError = `webhook_http_${res.status}`;
                break;
            }
        } catch (err: any) {
            lastError = err?.message || 'unknown_error';
            if (
                lastError.startsWith('ssrf_') ||
                lastError === 'ssrf_redirect_blocked' ||
                lastError === 'webhook_encryption_not_configured' ||
                lastError.startsWith('webhook_http_4')
            ) {
                break;
            }
            if (attempts >= maxAttempts) break;
            const delay = Math.floor(Math.random() * Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempts - 1)));
            await new Promise(r => setTimeout(r, delay));
        }
    }

    let dlqRecorded = false;
    await withTenantTx(tenantId, async (client) => {
        if (delivered) {
            await client.query(
                `UPDATE webhook_endpoints SET status = 'closed', failure_count = 0, next_probe_at = NULL, updated_at = now() WHERE id = $1 AND tenant_id = $2`,
                [endpointId, tenantId]
            );
        } else {
            const updateRes = await client.query(
                `UPDATE webhook_endpoints SET failure_count = failure_count + 1, updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING failure_count`,
                [endpointId, tenantId]
            );
            if ((updateRes.rowCount ?? 0) > 0 && updateRes.rows[0].failure_count >= 5) {
                await client.query(
                    `UPDATE webhook_endpoints SET status = 'open', next_probe_at = now() + interval '60 seconds', updated_at = now() WHERE id = $1 AND tenant_id = $2`,
                    [endpointId, tenantId]
                );
            }
            await client.query(
                `INSERT INTO webhook_dlq (tenant_id, endpoint_id, event_id, payload, last_error, attempts) VALUES ($1, $2, $3, $4, $5, $6)`,
                [tenantId, endpointId, eventId, JSON.stringify(payload), lastError, attempts]
            );
            dlqRecorded = true;
        }
    });

    return {
        delivered,
        status: lastStatus,
        attempts,
        error: delivered ? undefined : lastError,
        dlqRecorded,
    };
}

