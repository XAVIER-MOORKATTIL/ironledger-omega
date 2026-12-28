import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const dbUrl = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;
if (!dbUrl) {
  console.error("DATABASE_ADMIN_URL or DATABASE_URL is missing");
  process.exit(1);
}

const pool = new Pool({ 
    connectionString: dbUrl,
    connectionTimeoutMillis: 10000,
    query_timeout: 15000
});

async function migrate() {
  const client = await pool.connect();
  try {
    const resUser = await client.query('SELECT current_user');
    const currentUser = resUser.rows[0].current_user;
    
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const applied = (await client.query('SELECT filename, sha256 FROM schema_migrations')).rows;
    const migPath = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(migPath).filter(f => f.endsWith('.sql')).sort();
    
    for (const file of files) {
      const sqlRaw = fs.readFileSync(path.join(migPath, file), 'utf-8');
      const sql = sqlRaw.replace(/\r\n/g, '\n');
      const sha256 = crypto.createHash('sha256').update(sql).digest('hex');
      
      const existing = applied.find(a => a.filename === file);
      
      if (existing) {
        if (existing.sha256 !== sha256) {
          throw new Error(`SHA256 mismatch for ${file}`);
        }
        console.log(`${file}: already_applied`);
        continue;
      }
      
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)', [file, sha256]);
        await client.query('COMMIT');
        console.log(`${file}: applied (user: ${currentUser})`);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } catch (e) {
    console.error(e);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

migrate();
