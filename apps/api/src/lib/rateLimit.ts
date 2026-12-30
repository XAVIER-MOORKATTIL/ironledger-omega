import type { PoolClient } from 'pg';

export async function tenantRateLimit(
  client: PoolClient,
  bucket: string,
  maxRequests: number,
  windowSeconds: number
): Promise<{ allowed: boolean; retryAfter?: number }> {
  const windowStart = new Date(Math.floor(Date.now() / (windowSeconds * 1000)) * (windowSeconds * 1000));
  
  const query = `
    INSERT INTO api_rate_limits (key, tenant_id, window_start, request_count)
    VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid, $2, 1)
    ON CONFLICT (tenant_id, key, window_start)
    DO UPDATE SET request_count = api_rate_limits.request_count + 1
    RETURNING request_count;
  `;
  
  const result = await client.query(query, [bucket, windowStart]);
  const count = result.rows[0].request_count;
  
  if (count > maxRequests) {
    const retryAfter = Math.ceil((windowStart.getTime() + windowSeconds * 1000 - Date.now()) / 1000);
    return { allowed: false, retryAfter };
  }
  
  return { allowed: true };
}
