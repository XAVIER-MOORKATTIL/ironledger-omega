export function log(level: string, message: string, meta?: any) {
  const redacted = redact(meta);
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, message, ...redacted }));
}

function redact(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  const keys = ['authorization', 'cookie', 'set-cookie', 'mongodb_uri', 'database_url', 'password', 'secret', 'token', 'api_key'];
  const newObj = Array.isArray(obj) ? [...obj] : { ...obj };
  for (const key in newObj) {
    if (keys.includes(key.toLowerCase())) newObj[key] = '[REDACTED]';
    else if (typeof newObj[key] === 'object') newObj[key] = redact(newObj[key]);
  }
  return newObj;
}
