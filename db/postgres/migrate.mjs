import pg from 'pg';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function migrate() {
  const client = await pool.connect();
  let locked = false;
  try {
    await client.query('SELECT pg_advisory_lock(1)');
    locked = true;
    
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)`);
    const applied = (await client.query('SELECT version FROM schema_migrations')).rows.map(r => r.version);
    const migPath = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(migPath).filter(f => f.endsWith('.sql')).sort();
    
    for (const file of files) {
      const version = parseInt(file.split('_')[0]);
      if (applied.includes(version)) continue;
      
      console.log(`Applying ${file}`);
      const sql = fs.readFileSync(path.join(migPath, file), 'utf-8');
      
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock(1)');
    client.release();
    await pool.end();
  }
}

migrate();
