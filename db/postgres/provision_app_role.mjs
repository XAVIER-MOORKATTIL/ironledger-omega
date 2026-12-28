import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

async function provision() {
  const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');
  let envContent = '';
  if (fs.existsSync(envPath)) {
    envContent = fs.readFileSync(envPath, 'utf8');
  }
  
  // Find admin URL without loading it as a real .env file, just text replacement
  const adminUrlMatch = envContent.match(/^DATABASE_ADMIN_URL=([^\r\n]*)/m);
  const adminUrl = adminUrlMatch ? adminUrlMatch[1] : process.env.DATABASE_ADMIN_URL;

  if (!adminUrl) {
    console.error("DATABASE_ADMIN_URL missing");
    process.exit(1);
  }

  const pool = new Pool({ 
    connectionString: adminUrl,
    connectionTimeoutMillis: 10000,
    query_timeout: 15000 
  });
  
  try {
    const res = await pool.query("SELECT rolname FROM pg_roles WHERE rolname = 'ironledger_app'");
    const roleExists = res.rowCount > 0;
    let created = false;

    if (!roleExists) {
      const password = crypto.randomBytes(24).toString('hex');
      if (!/^[0-9a-f]{48}$/.test(password)) throw new Error('Invalid password generation');
      
      await pool.query(`CREATE ROLE ironledger_app WITH LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS CONNECTION LIMIT 10`);
      
      await pool.query(`ALTER ROLE ironledger_app SET statement_timeout = '10s'`);
      await pool.query(`ALTER ROLE ironledger_app SET lock_timeout = '5s'`);
      await pool.query(`ALTER ROLE ironledger_app SET idle_in_transaction_session_timeout = '15s'`);
      
      created = true;
      
      const adminUrlObj = new URL(adminUrl);
      adminUrlObj.username = 'ironledger_app';
      adminUrlObj.password = password;
      adminUrlObj.searchParams.set('sslmode', 'verify-full');
      
      const dbUrlLine = `DATABASE_URL=${adminUrlObj.toString()}`;
      if (envContent.includes('DATABASE_URL=')) {
        envContent = envContent.replace(/^DATABASE_URL=[^\r\n]*/m, dbUrlLine);
      } else {
        envContent += (envContent.endsWith('\n') ? '' : '\n') + dbUrlLine + '\n';
      }
      fs.writeFileSync(envPath, envContent);
    }

    const check = await pool.query(`
      SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication,
             CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN pg_has_role('ironledger_app', 'neon_superuser', 'MEMBER') ELSE false END AS is_neon_member
      FROM pg_roles WHERE rolname = 'ironledger_app'
    `);
    
    if (check.rows.length === 0) throw new Error('Role not found');
    const r = check.rows[0];
    
    if (r.rolsuper || r.rolbypassrls || r.rolcreaterole || r.rolcreatedb || r.rolreplication || r.is_neon_member) {
       console.error("Privilege escalation detected");
       process.exit(1);
    }
    
    console.log(JSON.stringify({
      role: 'ironledger_app',
      created,
      bypasses_rls: r.rolbypassrls,
      is_superuser: r.rolsuper,
      env_updated: created
    }));

  } finally {
    await pool.end();
  }
}

provision();
