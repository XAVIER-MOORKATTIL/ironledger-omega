import dns from 'node:dns/promises';
import net from 'node:net';
import https from 'node:https';
import http from 'node:http';
import { URL } from 'node:url';
import crypto from 'node:crypto';

export async function validateUrlAndResolveIp(rawUrl: string): Promise<{ address: string; family: number; hostname: string; port: number; pathname: string; search: string }> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    if (
      parsed.protocol === 'http:' &&
      process.env.NODE_ENV === 'test' &&
      process.env.ALLOW_LOOPBACK_TEST_WEBHOOKS === '1' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
    ) {
      // allowed in test hook with explicit flag and loopback
    } else {
      throw new Error('ssrf_invalid_protocol');
    }
  }

  const hostname = parsed.hostname;
  if (!hostname) throw new Error('ssrf_invalid_hostname');

  if (net.isIP(hostname)) {
    validateIpAddress(hostname);
    return {
      address: hostname,
      family: net.isIPv6(hostname) ? 6 : 4,
      hostname,
      port: parsed.port ? parseInt(parsed.port, 10) : 443,
      pathname: parsed.pathname,
      search: parsed.search,
    };
  }

  const resolved = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!resolved || resolved.length === 0) throw new Error('ssrf_dns_lookup_failed');

  const address = resolved[0]?.address;
  if (!address) throw new Error('ssrf_dns_lookup_failed');
  validateIpAddress(address);

  return {
    address,
    family: resolved[0]?.family || 4,
    hostname,
    port: parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80),
    pathname: parsed.pathname,
    search: parsed.search,
  };
}

function validateIpAddress(ip: string): void {
  const normalized = ip.toLowerCase();
  if (net.isIPv6(normalized)) {
    if (
      normalized === '::1' ||
      normalized.startsWith('fe80:') ||
      normalized.startsWith('fc00:') ||
      normalized.startsWith('fd00:') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:169.254.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:192.168.')
    ) {
      throw new Error('ssrf_blocked_ip');
    }
    return;
  }

  const parts = normalized.split('.').map((p) => parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) {
    throw new Error('ssrf_invalid_ip');
  }

  const [a, b] = parts;
  if (
    a === 127 || // 127.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 172 && b !== undefined && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 169 && b === 254) || // 169.254.0.0/16
    (a === 100 && b !== undefined && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    a === 0 || // 0.0.0.0/8
    a >= 224 // Multicast / reserved
  ) {
    throw new Error('ssrf_blocked_ip');
  }
}

export async function sendSignedWebhook(endpointUrl: string, secret: string, payload: Record<string, unknown>): Promise<{ status: number; body: string }> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const rawPayload = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawPayload}`).digest('hex');

  const validated = await validateUrlAndResolveIp(endpointUrl);
  const isHttps = endpointUrl.startsWith('https:');
  const lib = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        hostname: validated.address,
        port: validated.port,
        path: validated.pathname + validated.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(rawPayload),
          'X-IronLedger-Timestamp': timestamp,
          'X-IronLedger-Signature': signature,
          'Host': validated.hostname,
          'User-Agent': 'IronLedger-Webhook/1.0',
        },
        servername: validated.hostname,
        timeout: 5000,
        rejectUnauthorized: true,
      },
      (res) => {
        let data = '';
        let bytesRead = 0;
        res.on('data', (chunk) => {
          bytesRead += chunk.length;
          if (bytesRead > 1024 * 1024) {
            res.destroy(new Error('webhook_response_too_large'));
          } else {
            data += chunk;
          }
        });
        res.on('end', () => {
          resolve({ status: res.statusCode || 500, body: data });
        });
      }
    );

    req.on('error', (err) => {
      reject(err);
    });

    req.on('timeout', () => {
      req.destroy(new Error('webhook_timeout'));
    });

    req.write(rawPayload);
    req.end();
  });
}
